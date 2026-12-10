/** Who owns each tab of the shared Chrome, and when it was last used.
 *
 * MEASURED 2026-10-31: the hidden Chrome had run 2d11h with 139 processes and 41 renderers older than two days. Tabs named
 * with `tab: "<label>"` by parallel workers and sub-agents were never closed when the worker ended, and the owner's map of
 * pages lives in that worker's memory, so no other chat could list or close them.
 *
 * Every worker writes one small file per tab it holds (`computer/tabs/<targetId>.json`): the owner process, the label, when it
 * was opened and last used. A sweep, run by the browser host, by any worker using the browser, and by `clikcode doctor`, reads
 * them next to the browser's own target list (the DevTools HTTP endpoint, no Playwright needed) and closes what no one holds:
 * a tab whose owner process has ended, a tab no one recorded, a tab idle past a limit, and past a cap the tabs no one is working in.
 * Every close is logged.
 *
 * MEASURED 2026-11-27: one-shot `computer page read` commands left a tab behind per call, unrecorded (the record write raced the
 * process exit). Each sweeping process kept "first seen" for those in its own memory, so to a short-lived sweeper they were always
 * new: they outlived the cap while live agents' tabs, idle a dozen seconds between two clicks, were closed for it (5 closures of one
 * checkout in 8 minutes). Now a tab no one recorded gets a stand-in record on disk, so every process sees its true age, and it goes
 * after a short grace; the cap takes unrecorded and ownerless tabs first and never a running owner's working tab. */
import fs from 'node:fs/promises';
import path from 'node:path';
import { check, lifecycle, quiet, swallowed, type Check } from '../../runtime/lifecycle-log.js';
import { pidIsAlive } from '../../session/store/locks.js';
import { atomicWriteFile } from '../../session/store/files.js';
import { allLanes, laneDir } from './browser-lane.js';
import { deskHeldTargets } from './handoff-desk-store.js';

export interface TabRecord {
  /** The browser's own id for the page (CDP target id). */
  id: string;
  /** The `tab` name the agent gave; absent for a chat's default tab. */
  tab?: string;
  /** The worker process that holds the Page. 0: held by no process (a tab restored after a recycle, a parked tab). */
  ownerPid: number;
  /** A readable owner, for lists: "worker 1234 (session abc)". */
  owner: string;
  openedAt: number;
  lastUsedAt: number;
  url?: string;
  /** Kept open for a later command (a keygrab waiting for the user): exempt from owner and idle closing, until PARKED_MS. */
  parked?: boolean;
  /** A tab the host reopened after a recycle, for the worker that names this label to claim. */
  restoreFor?: string;
  /** The egress the page's traffic leaves through (egress.ts); absent for home. A recycle restores it into that egress's context. */
  egress?: string;
  /** Separate persistent browser profile; absent for the shared browser. */
  profile?: string;
  /** The address a live view of this tab is served at (show), while one is. */
  liveView?: string;
  /** A stand-in written by a sweep for a page no worker recorded: `openedAt` is when a sweep first saw it. A worker's own record
   * replaces it. */
  unrecorded?: boolean;
  /** The browser host's own blank page, kept so Chrome never quits for its last tab closing (browser-host.ts). Never closed by a
   * sweep or a cap while the host lives, and not counted toward the cap. */
  anchor?: boolean;
}

export interface BrowserTarget { id: string; type: string; url: string; title?: string; profile?: string }

interface TabLimits { idleMs: number; maxTabs: number }

const envNumber = (name: string, fallback: number, env: NodeJS.ProcessEnv): number => {
  const value = Number(env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
};

/** 20 minutes idle, 12 tabs. CLIKCODE_BROWSER_TAB_IDLE_MS and CLIKCODE_BROWSER_MAX_TABS change them. */
export function tabLimits(env: NodeJS.ProcessEnv = process.env): TabLimits {
  return { idleMs: envNumber('CLIKCODE_BROWSER_TAB_IDLE_MS', 20 * 60_000, env), maxTabs: Math.floor(envNumber('CLIKCODE_BROWSER_MAX_TABS', 12, env)) };
}

const PARKED_MS = 6 * 3_600_000;
/** A tab used this recently is never evicted for the cap. */
export const ACTIVE_MS = 10_000;
/** A page no one has recorded for this long is no one's: a worker writes its record before its open returns. */
export const UNRECORDED_GRACE_MS = 30_000;

const tabsDirectory = (stateDir: string, lane?: string): string => path.join(laneDir(stateDir, lane), 'tabs');
const tabFile = (stateDir: string, id: string, lane?: string): string => path.join(tabsDirectory(stateDir, lane), `${id.replace(/[^A-Za-z0-9_-]/g, '_')}.json`);

export async function writeTabRecord(stateDir: string, record: TabRecord): Promise<void> {
  try {
    await atomicWriteFile(tabFile(stateDir, record.id), JSON.stringify(record), { durable: false });
  } catch (error) { quiet('agent/computer/tab-registry')(error); }
}

/** A stand-in for a page no worker recorded, written only when no record exists (a worker's own record always wins). */
async function writeStandIn(stateDir: string, record: TabRecord, lane?: string): Promise<void> {
  try {
    await fs.mkdir(tabsDirectory(stateDir, lane), { recursive: true });
    await fs.writeFile(tabFile(stateDir, record.id, lane), JSON.stringify(record), { flag: 'wx' });
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') quiet('agent/computer/tab-registry')(error); }
}

async function removeTabRecord(stateDir: string, id: string, lane?: string): Promise<void> {
  await fs.unlink(tabFile(stateDir, id, lane)).catch(quiet('agent/computer/tab-registry'));
}

/** The tab records of one lane (this process's, unless named). None when there is no directory; one that cannot be read throws, never
 * "no records" (every page would read as no one's, and be closed as not recorded). */
export async function readTabRecords(stateDir: string, lane?: string): Promise<TabRecord[]> {
  const names = await fs.readdir(tabsDirectory(stateDir, lane)).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [] as string[];
    throw error;
  });
  const records: TabRecord[] = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    try {
      const record = JSON.parse(await fs.readFile(path.join(tabsDirectory(stateDir, lane), name), 'utf8')) as TabRecord;
      if (typeof record.id === 'string' && Number.isFinite(record.lastUsedAt) && Number.isFinite(record.openedAt)) records.push(record);
    } catch (error) { /* being rewritten, or damaged: the next sweep sees it whole */ swallowed('agent/computer/tab-registry', error); }
  }
  return records;
}

type CloseReason = 'owner ended' | 'not recorded' | 'idle' | 'over the tab cap' | 'asked to close';
interface Closure { id: string; reason: CloseReason }

/** Which tabs to close, and which records to forget (their page is gone). Pure.
 * `records` should already include a stand-in record for each page Chrome has that no worker recorded. */
export function planTabClosures(input: {
  records: readonly TabRecord[]; liveIds: ReadonlySet<string>; now: number; limits: TabLimits; alive: (pid: number) => boolean;
  /** Tabs the handoff desk holds for the user: never closed here, whatever their owner or age. */
  deskHeld?: ReadonlySet<string>;
}): { close: Closure[]; forget: string[] } {
  const { records, liveIds, now, limits, alive } = input;
  const deskHeld = input.deskHeld ?? new Set<string>();
  const forget = records.filter(record => !liveIds.has(record.id)).map(record => record.id);
  const live = records.filter(record => liveIds.has(record.id));
  const close: Closure[] = [];
  const kept: TabRecord[] = [];
  for (const record of live) {
    const idle = now - record.lastUsedAt;
    if (record.anchor && alive(record.ownerPid)) continue;
    if (deskHeld.has(record.id)) kept.push(record);
    else if (record.parked) {
      if (idle >= PARKED_MS) close.push({ id: record.id, reason: 'idle' }); else kept.push(record);
    } else if (record.unrecorded) {
      if (now - record.openedAt >= UNRECORDED_GRACE_MS) close.push({ id: record.id, reason: 'not recorded' }); else kept.push(record);
    } else if (record.ownerPid > 0 && !alive(record.ownerPid)) close.push({ id: record.id, reason: 'owner ended' });
    else if (idle >= limits.idleMs) close.push({ id: record.id, reason: 'idle' });
    else kept.push(record);
  }
  // Past the cap: tabs no one recorded first, then tabs no process holds, then live owners' spare tabs, least recently used first.
  // A running owner's working tab (its most recently used one under each tab name) is never closed for the cap: an agent thinking
  // between two clicks is not idle, and closing its page mid-flow loses the work. Over the cap with only working tabs is allowed.
  const holder = (record: TabRecord): string => `${record.ownerPid}\u0000${record.tab ?? ''}`;
  const working = new Map<string, TabRecord>();
  for (const record of kept) {
    if (record.ownerPid <= 0 || record.unrecorded) continue;
    const current = working.get(holder(record));
    if (!current || record.lastUsedAt > current.lastUsedAt) working.set(holder(record), record);
  }
  const rank = (record: TabRecord): number => record.unrecorded ? 0 : record.ownerPid <= 0 ? 1 : 2;
  let excess = kept.length - limits.maxTabs;
  for (const record of [...kept].sort((a, b) => rank(a) - rank(b) || a.lastUsedAt - b.lastUsedAt)) {
    if (excess <= 0) break;
    if (record.parked || deskHeld.has(record.id) || now - record.lastUsedAt < ACTIVE_MS) continue;
    if (working.get(holder(record)) === record) continue;
    close.push({ id: record.id, reason: 'over the tab cap' });
    excess--;
  }
  return { close, forget };
}

// ── the browser's own list of tabs ──────────────────────────────────────────────────────────────────────────────

/** A browser's DevTools address: undefined when it writes none (not running); a port file that cannot be read is unknown. */
async function devToolsEndpoint(stateDir: string, profile?: string, lane?: string): Promise<Check<string | undefined>> {
  const text = await check('agent/computer/tab-registry', fs.readFile(path.join(laneDir(stateDir, lane), ...(profile ? ['profiles', profile] : ['chrome']), 'DevToolsActivePort'), 'utf8'), { absentAs: '' });
  if (!text.known) return text;
  const port = Number(text.value.split('\n')[0]);
  return { known: true, value: Number.isInteger(port) && port > 0 && port < 65536 ? `http://127.0.0.1:${port}` : undefined };
}

async function devToolsBase(stateDir: string, profile?: string, lane?: string): Promise<string | undefined> {
  const base = await devToolsEndpoint(stateDir, profile, lane);
  return base.known ? base.value : undefined;
}

/** Discover live profile processes too, so every local browser uses the same registry and cleanup. Undefined when one of them cannot be
 * read (a port file, the profiles folder, a profile's lock): a list without it is partial, and a partial list forgets live tabs. */
async function browserEndpoints(stateDir: string, lane?: string): Promise<Array<{ base: string; profile?: string }> | undefined> {
  const endpoints: Array<{ base: string; profile?: string }> = [];
  const shared = await devToolsEndpoint(stateDir, undefined, lane);
  if (!shared.known) return undefined;
  if (shared.value) endpoints.push({ base: shared.value });
  const directory = path.join(laneDir(stateDir, lane), 'profiles');
  const names = await check('agent/computer/tab-registry', fs.readdir(directory), { absentAs: [] as string[] });
  if (!names.known) return undefined;
  for (const name of names.value) {
    if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(name)) continue;
    // A dead Chrome leaves its port file behind. It must not prevent other browsers from being swept. No lock: not running.
    const lock = await check('agent/computer/tab-registry', fs.readlink(path.join(directory, name, 'SingletonLock')), { absentAs: '' });
    if (!lock.known && process.platform !== 'win32') return undefined;
    const pid = Number(/-(\d+)$/.exec(lock.known ? lock.value : '')?.[1]);
    // Windows Chrome does not expose the Unix SingletonLock symlink; probe its endpoint conservatively.
    if (process.platform !== 'win32' && (!pid || !pidIsAlive(pid))) continue;
    const base = await devToolsEndpoint(stateDir, name, lane);
    if (!base.known) return undefined;
    if (base.value) endpoints.push({ base: base.value, profile: name });
  }
  return endpoints;
}

/** A partial target list is unsafe for cleanup: an unresponsive live browser keeps its records until it answers. */
async function listBrowserTargets(stateDir: string, lane?: string): Promise<BrowserTarget[] | undefined> {
  const endpoints = await browserEndpoints(stateDir, lane);
  if (!endpoints?.length) return undefined;
  try {
    return (await Promise.all(endpoints.map(async ({ base, profile }) => {
      const response = await fetch(`${base}/json/list`, { signal: AbortSignal.timeout(5_000) });
      if (!response.ok) throw new Error('Browser target list unavailable');
      const all = await response.json() as BrowserTarget[];
      return all.filter(target => target.type === 'page' && !/^devtools:/.test(target.url)).map(target => ({ ...target, ...(profile ? { profile } : {}) }));
    }))).flat();
  } catch (error) { swallowed('agent/computer/tab-registry', error); return undefined; } // unknown: nothing is swept on it
}

async function targetBase(stateDir: string, id: string, profile?: string, lane?: string): Promise<string | undefined> {
  const record = (await readTabRecords(stateDir, lane)).find(item => item.id === id);
  const name = profile ?? record?.profile;
  if (name && !/^[a-z0-9][a-z0-9-]{0,31}$/.test(name)) return undefined;
  return devToolsBase(stateDir, name, lane);
}

async function closeBrowserTarget(stateDir: string, id: string, profile?: string, lane?: string): Promise<boolean> {
  const base = await targetBase(stateDir, id, profile, lane);
  if (!base) return false;
  try { return (await fetch(`${base}/json/close/${encodeURIComponent(id)}`, { signal: AbortSignal.timeout(5_000) })).ok; }
  catch (error) { swallowed('agent/computer/tab-registry', error); return false; } // not closed: its record is kept
}

/** Bring a page to the front of its own local browser window, in whichever lane it is. */
export async function activateBrowserTarget(stateDir: string, id: string): Promise<boolean> {
  const view = (await allTabs(stateDir, { lane: 'all' }))?.find(item => item.id === id);
  if (!view) return false;
  const base = await targetBase(stateDir, id, view.profile, view.lane);
  if (!base) return false;
  try { return (await fetch(`${base}/json/activate/${encodeURIComponent(id)}`, { signal: AbortSignal.timeout(5_000) })).ok; }
  catch (error) { swallowed('agent/computer/tab-registry', error); return false; }
}

interface SweepDeps {
  now?: number;
  limits?: TabLimits;
  alive?: (pid: number) => boolean;
  list?: () => Promise<BrowserTarget[] | undefined>;
  close?: (id: string) => Promise<boolean>;
  /** Close only for these reasons (the rest wait for a full sweep). */
  only?: readonly CloseReason[];
  /** The lane to work in (default: this process's). */
  lane?: string;
}

/** A page's address without its query or fragment: a sign-in's carries state, codes and tokens, and this list is printed. */
export function listedUrl(url: string): string {
  try { const parsed = new URL(url); return /^https?:$/.test(parsed.protocol) ? `${parsed.origin}${parsed.pathname}${parsed.search || parsed.hash ? '?…' : ''}` : url; }
  catch { return url.replace(/[?#].*$/, ''); }
}

/** `lane` is set for a tab outside the `main` lane. */
export interface TabView extends TabRecord { title?: string; recorded: boolean; lane?: string }

const standIn = (target: Pick<BrowserTarget, 'id' | 'url' | 'profile'>, now: number): TabRecord => ({ id: target.id, ownerPid: 0, owner: 'not recorded', openedAt: now, lastUsedAt: now, url: target.url, ...(target.profile ? { profile: target.profile } : {}), unrecorded: true });

/** Every page in the lane's Chrome with its owner, joined from the records and the browser's own list. `lane: 'all'` reads every lane
 * (for lists and for actions that name a tab); the default is this process's own, which is what a janitor must sweep. */
export async function allTabs(stateDir: string, deps: Pick<SweepDeps, 'now' | 'list' | 'lane'> = {}): Promise<TabView[] | undefined> {
  if (deps.lane === 'all') {
    const perLane = await Promise.all((await allLanes(stateDir)).map(async name => allTabs(stateDir, { ...(deps.now !== undefined ? { now: deps.now } : {}), ...(deps.list ? { list: deps.list } : {}), lane: name })));
    return perLane.some(views => views) ? perLane.flatMap(views => views ?? []) : undefined;
  }
  const now = deps.now ?? Date.now();
  const targets = await (deps.list ?? (() => listBrowserTargets(stateDir, deps.lane)))();
  if (!targets) return undefined;
  const lane = deps.lane !== undefined && deps.lane !== 'main' ? { lane: deps.lane } : {};
  // Records that cannot be read: unknown, like a target list that cannot be (every page would read as no one's).
  const records = await check('agent/computer/tab-registry', readTabRecords(stateDir, deps.lane));
  if (!records.known) return undefined;
  const byId = new Map(records.value.map(record => [record.id, record]));
  return targets.map((target): TabView => {
    const record = byId.get(target.id);
    if (record) return { ...record, ...(target.profile ? { profile: target.profile } : {}), url: target.url || record.url, ...(target.title ? { title: target.title } : {}), recorded: true, ...lane };
    return { ...standIn(target, now), ...(target.title ? { title: target.title } : {}), recorded: false, ...lane };
  });
}

function logName(view: TabRecord): { tab: string; owner: string; url: string } {
  let url = view.url ?? '';
  try { const parsed = new URL(url); url = `${parsed.origin}${parsed.pathname}`; } catch { /* fail-open-ok: about:blank */ }
  return { tab: view.tab ?? '(default)', owner: view.owner, url: url.slice(0, 120) };
}

/** Close one tab and log it. */
async function closeTabLogged(stateDir: string, view: TabView, reason: CloseReason, deps: SweepDeps = {}): Promise<boolean> {
  const now = deps.now ?? Date.now();
  const closed = await (deps.close ?? (id => closeBrowserTarget(stateDir, id, view.profile, view.lane)))(view.id);
  if (closed) {
    await removeTabRecord(stateDir, view.id, view.lane);
    lifecycle('browser.tab.closed', { id: view.id, reason, ageMs: now - view.openedAt, idleMs: now - view.lastUsedAt, ...logName(view) });
  }
  return closed;
}

/** One pass: close the tabs nobody holds, forget records of pages that are gone. Never closes the last page (Chrome would quit).
 * Returns what it closed. */
export async function sweepTabs(stateDir: string, deps: SweepDeps = {}): Promise<{ view: TabView; reason: CloseReason }[]> {
  const now = deps.now ?? Date.now();
  const views = await allTabs(stateDir, { now, ...(deps.list ? { list: deps.list } : {}), ...(deps.lane ? { lane: deps.lane } : {}) });
  if (!views) return [];
  const live = new Set(views.map(view => view.id));
  const records = await readTabRecords(stateDir, deps.lane);
  // What the desk holds for the user, or no sweep: a held tab is never closed on a read that failed.
  const held = await check('agent/computer/tab-registry', deskHeldTargets(stateDir, now, deps.lane));
  if (!held.known) return [];
  const deskHeld = held.value;
  const plan = planTabClosures({ records: views, liveIds: live, now, limits: deps.limits ?? tabLimits(), alive: deps.alive ?? pidIsAlive, deskHeld });
  for (const id of records.map(record => record.id)) if (!live.has(id)) await removeTabRecord(stateDir, id, deps.lane);
  // A page no one recorded gets its stand-in on disk, so the next sweep, in whatever process, sees how long it has been there.
  for (const view of views) if (!view.recorded) await writeStandIn(stateDir, standIn({ id: view.id, url: view.url ?? '', ...(view.profile ? { profile: view.profile } : {}) }, now), deps.lane);
  // Chrome quits with its last window: leave the most recently used page.
  let closes = deps.only ? plan.close.filter(entry => deps.only!.includes(entry.reason)) : plan.close;
  for (const profile of new Set(views.map(view => view.profile))) {
    const group = views.filter(view => view.profile === profile);
    if (group.every(view => closes.some(entry => entry.id === view.id))) {
      const spare = [...group].sort((a, b) => b.lastUsedAt - a.lastUsedAt)[0]!.id;
      closes = closes.filter(entry => entry.id !== spare);
    }
  }
  const done: { view: TabView; reason: CloseReason }[] = [];
  for (const entry of closes) {
    const view = views.find(item => item.id === entry.id)!;
    if (await closeTabLogged(stateDir, view, entry.reason, { ...deps, now })) done.push({ view, reason: entry.reason });
  }
  return done;
}

/** Close one tab by the browser's id, whoever holds it (the user asked: `clikcode computer browsers close`). */
export async function closeTabById(stateDir: string, id: string, deps: SweepDeps = {}): Promise<boolean> {
  const view = ((await allTabs(stateDir, { lane: deps.lane ?? 'all', ...(deps.list ? { list: deps.list } : {}) })) ?? []).find(item => item.id === id);
  return view && !view.anchor ? closeTabLogged(stateDir, view, 'asked to close', deps) : false;
}

/** Close every tab carrying this label, whoever holds it. Returns the tabs closed. */
export async function closeTabsByLabel(stateDir: string, label: string, deps: SweepDeps = {}): Promise<TabView[]> {
  const views = (await allTabs(stateDir, { ...(deps.lane ? { lane: deps.lane } : {}), ...(deps.list ? { list: deps.list } : {}) })) ?? [];
  const closed: TabView[] = [];
  // Unread throws (callers log it): a tab the desk holds for the user is never closed on a read that failed.
  const deskHeld = await deskHeldTargets(stateDir, undefined, deps.lane);
  for (const view of views.filter(item => item.tab === label && !item.anchor && !deskHeld.has(item.id))) if (await closeTabLogged(stateDir, view, 'asked to close', deps)) closed.push(view);
  return closed;
}

/** Close every tab a process holds (its worker is stopping). */
export async function closeTabsOfOwner(stateDir: string, pid: number, deps: SweepDeps = {}): Promise<number> {
  const views = (await allTabs(stateDir, { ...(deps.lane ? { lane: deps.lane } : {}), ...(deps.list ? { list: deps.list } : {}) })) ?? [];
  let count = 0;
  const deskHeld = await deskHeldTargets(stateDir, undefined, deps.lane);
  for (const view of views.filter(item => item.ownerPid === pid && !item.parked && !item.anchor && !deskHeld.has(item.id))) if (await closeTabLogged(stateDir, view, 'owner ended', deps)) count++;
  return count;
}

/** `40s`, `12m`, `3h`, `2d`: a tab's age, rounded to one unit -- coarser than
 * harness/protocol/format.ts's formatDuration, which is a call's run time. */
function roughAge(ms: number): string {
  const minutes = Math.max(0, Math.round(ms / 60_000));
  if (minutes < 1) return `${Math.max(0, Math.round(ms / 1_000))}s`;
  if (minutes < 120) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours}h` : `${Math.round(hours / 24)}d`;
}

/** One line per tab of the shared Chrome, with owner, age and idle time. */
export function describeTabs(views: readonly TabView[], now: number = Date.now(), options: { mine?: string | undefined; limits?: TabLimits } = {}): string {
  const shown = views.filter(view => !view.anchor);
  if (!shown.length) return 'No tab is open in the shared browser.';
  const limits = options.limits ?? tabLimits();
  const lines = [...shown].sort((a, b) => a.openedAt - b.openedAt).map(view => {
    const name = view.tab ? `tab "${view.tab}"` : 'default tab';
    const state = view.parked ? ', parked' : view.restoreFor !== undefined && view.ownerPid === 0 ? ', restored, unclaimed' : '';
    const title = view.title ? `"${view.title.replace(/\s+/g, ' ').slice(0, 60)}" ` : '';
    return `- ${name} · ${view.owner}${state} · open ${roughAge(now - view.openedAt)}, idle ${roughAge(now - view.lastUsedAt)} · ${title}${(view.url ?? '').slice(0, 100)}`;
  });
  return `All tabs in the shared browser (${shown.length}; tabs idle ${roughAge(limits.idleMs)} or whose worker ended are closed, at most ${limits.maxTabs} are kept; close any with tab: "<name>"):\n${lines.join('\n')}`;
}
