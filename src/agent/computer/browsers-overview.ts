/** Every page ClikCode's shared Chrome has open, who holds it, and what is waiting on the person: `clikcode computer browsers` and
 * `/browsers`. Read from what is already written down (the tab records, tab-registry.ts, and the handoff desk, handoff-desk-store.ts)
 * joined with the browser's own list of pages; nothing here keeps a list of its own. A page the browser has and no record names is
 * shown as unrecorded. */
import { readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import { fallback, swallowed } from '../../runtime/lifecycle-log.js';
import { pidIsAlive } from '../../session/store/locks.js';
import { measureBrowser, type BrowserLoad } from './browser-janitor.js';
import { allLanes, MAIN_LANE } from './browser-lane.js';
import { computerHostFile, runningHostDisplay, type HostDisplay } from './browser-host.js';
import { readDeskInfo, type DeskInfo } from './handoff-desk-store.js';
import { listTabStates, type TabState } from './tab-control.js';
import { listNotices, noticesText, type Notice } from './notices.js';
import { allTabs, listedUrl, type TabView } from './tab-registry.js';

export interface BrowserTabRow {
  /** 1, 2, 3...: how the actions name a tab. */
  n: number;
  id: string;
  /** The tab name the agent gave; absent for a chat's default tab. */
  name?: string;
  owner: string;
  ownerPid: number;
  /** The chat whose worker holds it, when one does. */
  chat?: string;
  /** The holder is a running process (a parked or restored tab is held by none). */
  ownerAlive: boolean;
  url: string;
  title?: string;
  ageMs: number;
  idleMs: number;
  parked: boolean;
  egress?: string;
  profile?: string;
  recorded: boolean;
  /** The browser lane whose Chrome holds it (`main` unless a lane was named: browser-lane.ts). */
  lane: string;
  /** The agent asked the person for this tab (a captcha, a code), and how long ago. */
  help?: { label: string; kind: string; note?: string; askedMs: number };
  /** The person has taken the tab over from a live view: the agent is paused on it. */
  userHolds?: boolean;
}

/** One browser host besides the main one (a lane such as `loop`): its own Chrome, its own load. */
export interface LaneHost { lane: string; running: boolean; hostPid?: number; ageMs?: number; renderers?: number; bytes?: number; desk?: boolean; tabs: number }

export interface BrowsersOverview {
  running: boolean;
  display?: HostDisplay;
  hostPid?: number;
  ageMs?: number;
  renderers?: number;
  bytes?: number;
  /** The live-view server is up (a link needs a ticket: `clikcode computer browsers open`). */
  desk?: boolean;
  /** The other lanes' hosts (empty when only `main` exists). The fields above describe the `main` host. */
  lanes: LaneHost[];
  tabs: BrowserTabRow[];
  /** What background programs told the person (`clikcode notify`), open until dismissed or cleared. */
  notices: Notice[];
  totals: { tabs: number; asking: number; longestAskMs: number; unrecorded: number };
}

export interface OverviewDeps {
  now?: number;
  tabs?: () => Promise<TabView[] | undefined>;
  hostPid?: (lane: string) => Promise<number | undefined>;
  display?: (lane: string) => Promise<HostDisplay | undefined>;
  measure?: (pid: number) => BrowserLoad;
  ageOf?: (pid: number) => number | undefined;
  desk?: (lane: string) => Promise<{ info: DeskInfo | undefined; states: TabState[] }>;
  chats?: () => Promise<Map<number, string>>;
  alive?: (pid: number) => boolean;
  notices?: () => Promise<Notice[]>;
}

async function hostPidOf(stateDir: string, lane?: string): Promise<number | undefined> {
  try {
    const pid = Number((JSON.parse(await fs.readFile(computerHostFile(stateDir, lane), 'utf8')) as { pid?: unknown }).pid);
    return Number.isSafeInteger(pid) && pid > 1 && pidIsAlive(pid) ? pid : undefined;
  } catch (error) { return swallowed('agent/computer/browsers-overview', error); }
}

/** How long a process has run, from /proc (Linux); undefined elsewhere. */
export function processAgeMs(pid: number, read: (file: string) => string = file => readFileSync(file, 'utf8')): number | undefined {
  try {
    const stat = read(`/proc/${pid}/stat`);
    const startTicks = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]);
    const uptime = Number(read('/proc/uptime').split(' ')[0]);
    if (!Number.isFinite(startTicks) || !Number.isFinite(uptime)) return undefined;
    return Math.max(0, Math.round((uptime - startTicks / 100) * 1000));
  } catch (error) { return swallowed('agent/computer/browsers-overview', error); }
}

async function workerChats(): Promise<Map<number, string>> {
  const { listWorkerRecords } = await import('../../worker/registry.js');
  return new Map((await listWorkerRecords().catch(fallback('agent/computer/browsers-overview', []))).map(record => [record.pid, record.sessionId]));
}

export { listedUrl } from './tab-registry.js';

export async function browsersOverview(stateDir: string, deps: OverviewDeps = {}): Promise<BrowsersOverview> {
  const now = deps.now ?? Date.now();
  const alive = deps.alive ?? pidIsAlive;
  const lanes = await allLanes(stateDir);
  const [views, chats, notices, hosts] = await Promise.all([
    (deps.tabs ?? (() => allTabs(stateDir, { now, lane: 'all' })))(),
    (deps.chats ?? workerChats)().catch(fallback('agent/computer/browsers-overview', new Map<number, string>())),
    (deps.notices ?? (() => listNotices(stateDir)))().catch(fallback('agent/computer/browsers-overview', [] as Notice[])),
    Promise.all(lanes.map(async lane => {
      const [hostPid, display, desk] = await Promise.all([
        (deps.hostPid ?? (name => hostPidOf(stateDir, name)))(lane),
        (deps.display ?? (name => runningHostDisplay(stateDir, undefined, name)))(lane),
        (deps.desk ?? (async name => ({ info: await readDeskInfo(stateDir, undefined, name), states: await listTabStates(stateDir, name) })))(lane).catch(fallback('agent/computer/browsers-overview', { info: undefined, states: [] as TabState[] })),
      ]);
      return { lane, hostPid, display, desk };
    })),
  ]);
  const deskOf = new Map(hosts.map(host => [host.lane, host.desk]));
  const tabs = (views ?? []).map((view, index): BrowserTabRow => {
    const lane = view.lane ?? MAIN_LANE;
    const desk = deskOf.get(lane) ?? { info: undefined, states: [] as TabState[] };
    const state = desk.states.find(candidate => candidate.targetId === view.id);
    const chat = view.ownerPid ? chats.get(view.ownerPid) : undefined;
    return {
      n: index + 1, id: view.id, lane, ...(view.tab ? { name: view.tab } : {}), owner: view.owner, ownerPid: view.ownerPid, ...(chat ? { chat } : {}),
      ownerAlive: view.ownerPid > 0 && alive(view.ownerPid), url: listedUrl(view.url ?? ''), ...(view.title ? { title: view.title } : {}),
      ageMs: Math.max(0, now - view.openedAt), idleMs: Math.max(0, now - view.lastUsedAt), parked: view.parked === true,
      ...(view.egress ? { egress: view.egress } : {}), ...(view.profile ? { profile: view.profile } : {}), recorded: view.recorded,
      ...(state?.help ? { help: { label: state.help.label, kind: state.help.kind, ...(state.help.note ? { note: state.help.note } : {}), askedMs: Math.max(0, now - state.help.since) } } : {}),
      ...(state?.control ? { userHolds: true } : {}),
    };
  });
  const loadOf = (hostPid: number | undefined): { load?: BrowserLoad; ageMs?: number } => {
    if (!hostPid) return {};
    const ageMs = (deps.ageOf ?? processAgeMs)(hostPid);
    return { load: (deps.measure ?? (pid => measureBrowser(pid)))(hostPid), ...(ageMs !== undefined ? { ageMs } : {}) };
  };
  const main = hosts.find(host => host.lane === MAIN_LANE)!;
  const mainLoad = loadOf(main.hostPid);
  const others = hosts.filter(host => host.lane !== MAIN_LANE).map((host): LaneHost => {
    const { load, ageMs } = loadOf(host.hostPid);
    const count = tabs.filter(tab => tab.lane === host.lane).length;
    return {
      lane: host.lane, running: host.hostPid !== undefined, ...(host.hostPid ? { hostPid: host.hostPid } : {}), ...(ageMs !== undefined ? { ageMs } : {}),
      ...(load ? { renderers: load.renderers, bytes: load.bytes } : {}),
      ...(host.desk.info ? { desk: true } : {}), tabs: count,
    };
  });
  const asks = tabs.flatMap(tab => tab.help ? [tab.help.askedMs] : []);
  return {
    running: views !== undefined,
    ...(main.display ? { display: main.display } : {}),
    ...(main.hostPid ? { hostPid: main.hostPid } : {}),
    ...(mainLoad.ageMs !== undefined ? { ageMs: mainLoad.ageMs } : {}),
    ...(mainLoad.load ? { renderers: mainLoad.load.renderers, bytes: mainLoad.load.bytes } : {}),
    ...(main.desk.info ? { desk: true } : {}),
    lanes: others,
    tabs,
    notices,
    totals: { tabs: tabs.length, asking: asks.length, longestAskMs: asks.length ? Math.max(...asks) : 0, unrecorded: tabs.filter(tab => !tab.recorded).length },
  };
}

export function duration(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 48 ? `${h}h${m % 60 ? ` ${m % 60}m` : ''}` : `${Math.floor(h / 24)}d ${h % 24}h`;
}

function shortUrl(url: string): string {
  try { const parsed = new URL(url); return /^https?:$/.test(parsed.protocol) ? `${parsed.host}${parsed.pathname === '/' ? '' : parsed.pathname}`.slice(0, 70) : url.slice(0, 70); }
  catch { return url.slice(0, 70); }
}

function ownerText(tab: BrowserTabRow): string {
  if (!tab.recorded) return 'unrecorded (no record names it)';
  const who = tab.chat ? `chat ${tab.chat.slice(0, 8)}` : tab.owner;
  return `${tab.name ? `"${tab.name}" · ` : ''}${who}${tab.ownerPid > 0 && !tab.ownerAlive ? ' (ended)' : ''}`;
}

/** The list as a person reads it. `how` is the line that says how to act on a tab (the CLI and the slash command say it differently). */
export function browsersText(overview: BrowsersOverview, how: string, options: { now?: number; dismiss?: string } = {}): string {
  const notices = noticesText(overview.notices, options.now ?? Date.now(), options.dismiss ?? 'Dismiss one: clikcode notify --clear --key <key>');
  if (!overview.running) return [...notices, ...(notices.length ? [''] : []), 'ClikCode\'s browser is not running: no tabs are open. It starts by itself with the first browser_use call.'].join('\n');
  const gb = overview.bytes !== undefined ? `${(overview.bytes / 2 ** 30).toFixed(1)} GB` : undefined;
  const browser = [
    overview.display ? `window ${overview.display === 'hidden' ? 'hidden (virtual display)' : overview.display === 'visible' ? 'on the desktop' : 'headless'}` : undefined,
    overview.ageMs !== undefined ? `up ${duration(overview.ageMs)}` : undefined,
    overview.renderers !== undefined ? `${overview.renderers} renderers` : undefined,
    gb,
  ].filter(Boolean).join(', ');
  const { totals } = overview;
  const lines = [
    `ClikCode browser: ${totals.tabs} tab${totals.tabs === 1 ? '' : 's'} open, ${totals.asking} asking for you${totals.asking ? ` (longest ${duration(totals.longestAskMs)})` : ''}${totals.unrecorded ? `, ${totals.unrecorded} unrecorded` : ''}${browser ? ` · ${browser}` : ''}`,
    '',
  ];
  for (const host of overview.lanes) {
    const load = [host.running ? undefined : 'not running', host.ageMs !== undefined ? `up ${duration(host.ageMs)}` : undefined, host.renderers !== undefined ? `${host.renderers} renderers` : undefined, host.bytes !== undefined ? `${(host.bytes / 2 ** 30).toFixed(1)} GB` : undefined].filter(Boolean).join(', ');
    lines.push(`Lane ${host.lane}: ${host.tabs} tab${host.tabs === 1 ? '' : 's'}${load ? ` · ${load}` : ''}`);
  }
  if (overview.lanes.length) lines.push('');
  for (const tab of overview.tabs) {
    const flags = [
      tab.help ? `ASKS FOR YOU ${duration(tab.help.askedMs)}: ${tab.help.label} [${tab.help.kind}]${tab.help.note ? ` ${tab.help.note}` : ''}` : undefined,
      tab.userHolds ? 'YOU HAVE IT (agent paused)' : undefined,
      tab.lane !== MAIN_LANE ? `lane ${tab.lane}` : undefined,
      tab.parked ? 'parked' : undefined,
      tab.profile ? `profile ${tab.profile}` : undefined,
      tab.egress ? `via ${tab.egress}` : undefined,
    ].filter(Boolean);
    lines.push(`${String(tab.n).padStart(2)}. ${tab.title ? `${tab.title.slice(0, 60)} · ` : ''}${shortUrl(tab.url)}`);
    lines.push(`    ${ownerText(tab)} · opened ${duration(tab.ageMs)} ago, used ${duration(tab.idleMs)} ago${flags.length ? ` · ${flags.join(' · ')}` : ''}`);
  }
  if (overview.desk) lines.push('', 'Watch one live, and take it over when you want: clikcode computer browsers open <n> (a link that expires; the same from a phone, any browser, or a plain terminal).');
  if (notices.length) lines.push('', ...notices);
  lines.push('', how);
  return lines.join('\n');
}

/** A tab named by the person: its number in the list, its tab name, or the start of the browser's id. */
export function pickTab(overview: BrowsersOverview, which: string): BrowserTabRow {
  const word = which.trim();
  const byNumber = /^\d+$/.test(word) ? overview.tabs.find(tab => tab.n === Number(word)) : undefined;
  const found = byNumber ?? overview.tabs.find(tab => tab.name === word) ?? (word.length >= 4 ? overview.tabs.find(tab => tab.id.toLowerCase().startsWith(word.toLowerCase())) : undefined);
  if (!found) throw new Error(`No open tab is "${word}". Name one by its number in the list, its tab name, or the start of its id.`);
  return found;
}
