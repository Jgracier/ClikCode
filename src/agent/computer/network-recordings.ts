/** Session-long network recordings (`network_record`, `clikcode computer network record`), held by the browser host.
 *
 * A recording must outlive the tool call or CLI process that started it, so it lives in the host: the one long-lived process that owns
 * Chrome. The host attaches to the tab's pages over its own browser-level CDP socket (which also reaches pages in egress contexts) and
 * records with the same engine as the one-call `network` action (network-capture.ts). A recording is named by its tab label (or, with
 * no label, by the worker process). While one runs the host leaves a marker file under computer/netrec/, and a worker that opens or
 * adopts a page for that label asks the host to attach it too (`joinRecording`), so pages opened after the start are recorded. */
import fs from 'node:fs/promises';
import path from 'node:path';
import { check, fallback, knownAs, lifecycle, quiet, type Check } from '../../runtime/lifecycle-log.js';
import { askHost, readHostJson, EgressNotServed, type BrowserCdp } from './egress-host.js';
import { NetworkRecorder, type CdpLike } from './network-capture.js';
import { readTabRecords } from './tab-registry.js';
import { registrableDomain, type Trace } from './network-trace.js';

/** A recording's name: the tab label, or this worker when it has none. */
export const recordingKey = (tab?: string): string => tab || `worker-${process.pid}`;
const KEY = /^[a-z0-9][a-z0-9._-]{0,119}$/i;
const markerDir = (stateDir: string): string => path.join(stateDir, 'computer', 'netrec');
const markerPath = (stateDir: string, key: string): string => path.join(markerDir(stateDir), `${encodeURIComponent(key)}.json`);
interface Marker { hostPid: number; startedAt: string }

interface Recording { recorder: NetworkRecorder; targets: Map<string, string | undefined> }
type Listener = (params: never) => void;

/** The host's recordings. One per key; the host's own CDP socket carries every page session they attach. */
export class HostRecordings {
  private readonly live = new Map<string, Recording>();
  /** Event listeners per attached session id. */
  private readonly sessions = new Map<string, Map<string, Listener[]>>();
  private readonly connections = new Map<string, BrowserCdp>();
  private readonly listening = new WeakSet<BrowserCdp>();

  constructor(private readonly stateDir: string, private readonly cdp: (target?: string) => Promise<BrowserCdp>, private readonly pid = process.pid) {}

  /** Markers a previous host left: its recordings went with it. */
  async clearStale(): Promise<void> {
    const names = await fs.readdir(markerDir(this.stateDir)).catch(fallback('agent/computer/network-recordings', [] as string[])); // cleanup: one not cleared now is cleared next start
    for (const name of names) {
      const file = path.join(markerDir(this.stateDir), name);
      // A marker that cannot be read is left: it may be a host's that runs.
      const marker = await readMarkerFile(file);
      if (marker.known && marker.value?.hostPid !== this.pid) await fs.unlink(file).catch(quiet('agent/computer/network-recordings'));
    }
  }

  /** One request line from the host's socket. */
  async handle(asked: Record<string, unknown>): Promise<unknown> {
    const key = String(asked.key ?? '');
    if (!KEY.test(key)) throw new Error('A recording is named by a tab label: letters, digits, dots, dashes and underscores.');
    const targets = (Array.isArray(asked.targets) ? asked.targets : asked.target !== undefined ? [asked.target] : []).map(String).filter(id => /^[\w-]{1,64}$/.test(id));
    switch (asked.netrec) {
      case 'start': return this.start(key, targets, typeof asked.signOut === 'string' && /^[\w-]{1,64}$/.test(asked.signOut) ? asked.signOut : undefined);
      case 'attach': { for (const target of targets) await this.attach(key, target); return { attached: this.live.get(key)?.targets.size ?? 0 }; }
      case 'stop': return { trace: await this.stop(key) };
      case 'status': { const recording = this.live.get(key); return recording ? { running: true, startedAt: recording.recorder.startedAt.toISOString(), calls: recording.recorder.size, pages: recording.targets.size } : { running: false }; }
      default: throw new Error('Unknown recording request.');
    }
  }

  /** With `signOut` (a page's target id), that page's site is signed out once attached (signOutSite), so the sign-in made next is in
   * the recording: a session the browser already held would leave the trace with no login call at all. */
  async start(key: string, targets: readonly string[], signOut?: string): Promise<{ startedAt: string; attached: number; already?: true; signedOut?: SignedOut }> {
    const running = this.live.get(key);
    const recording = running ?? { recorder: new NetworkRecorder(), targets: new Map<string, string | undefined>() };
    if (!running) {
      this.live.set(key, recording);
      await fs.mkdir(markerDir(this.stateDir), { recursive: true });
      await fs.writeFile(markerPath(this.stateDir, key), JSON.stringify({ hostPid: this.pid, startedAt: recording.recorder.startedAt.toISOString() } satisfies Marker), { mode: 0o600 });
    }
    try {
      // Registry entries can be stale; explicit targets are required. Never report a recording as started
      // after silently failing to attach the page the caller asked to record.
      // Explicit targets are required and attached above; the labelled ones are extra, best effort.
      const labelled = (await readTabRecords(this.stateDir).catch(fallback('agent/computer/network-recordings', []))).filter(record => record.tab === key).map(record => record.id);
      const required = new Set([...targets, ...(signOut ? [signOut] : [])]);
      for (const target of required) await this.attach(key, target);
      for (const target of new Set(labelled)) if (!required.has(target)) await this.attach(key, target).catch(quiet('agent/computer/network-recordings'));
      const sessionId = signOut ? recording.targets.get(signOut) : undefined;
      if (signOut && !sessionId) throw new Error('The page to sign out is not open: open the app in this tab first.');
      const signedOut = sessionId ? await signOutSite(await this.cdp(signOut), signOut!, sessionId) : undefined;
      lifecycle('browser.netrec.start', { key, pages: recording.targets.size, ...(signedOut ? { signedOut: signedOut.site } : {}) });
      return { startedAt: recording.recorder.startedAt.toISOString(), attached: recording.targets.size, ...(running ? { already: true as const } : {}), ...(signedOut ? { signedOut } : {}) };
    } catch (error) {
      // Roll back only the recording created by this request; an existing recording belongs to its caller.
      if (!running) await this.stop(key).catch(quiet('agent/computer/network-recordings'));
      throw error;
    }
  }

  async attach(key: string, target: string): Promise<void> {
    const recording = this.live.get(key);
    if (!recording || recording.targets.has(target)) return;
    recording.targets.set(target, undefined);
    try {
      const cdp = await this.cdp(target);
      this.listen(cdp);
      const info = (await cdp.send('Target.getTargetInfo', { targetId: target })).targetInfo as { type?: string; url?: string } | undefined;
      if (info?.type !== 'page') throw new Error('not a page');
      if (!recording.recorder.origin && info.url && /^https?:/.test(info.url)) recording.recorder.origin = new URL(info.url).origin;
      const sessionId = String((await cdp.send('Target.attachToTarget', { targetId: target, flatten: true })).sessionId ?? '');
      if (!sessionId) throw new Error('no session');
      recording.targets.set(target, sessionId);
      this.sessions.set(sessionId, new Map());
      this.connections.set(sessionId, cdp);
      await recording.recorder.attach(this.session(cdp, sessionId), target);
    } catch (error) {
      const sessionId = recording.targets.get(target);
      recording.targets.delete(target);
      if (sessionId) {
        this.sessions.delete(sessionId);
        const cdp = this.connections.get(sessionId);
        this.connections.delete(sessionId);
        await cdp?.send('Target.detachFromTarget', { sessionId }).catch(quiet('agent/computer/network-recordings'));
      }
      throw error;
    }
  }

  async stop(key: string): Promise<Trace> {
    const recording = this.live.get(key);
    await fs.unlink(markerPath(this.stateDir, key)).catch(quiet('agent/computer/network-recordings'));
    if (!recording) throw new Error(`No network recording is running for "${key}". It may never have started, or the browser restarted since (a recording lives in the running browser).`);
    this.live.delete(key);
    await recording.recorder.settle(10_000);
    const trace = recording.recorder.trace();
    for (const sessionId of recording.targets.values()) {
      if (!sessionId) continue;
      this.sessions.delete(sessionId);
      const cdp = this.connections.get(sessionId);
      this.connections.delete(sessionId);
      await cdp?.send('Target.detachFromTarget', { sessionId }).catch(quiet('agent/computer/network-recordings'));
    }
    lifecycle('browser.netrec.stop', { key, calls: trace.calls.length });
    return trace;
  }

  private listen(cdp: BrowserCdp): void {
    if (this.listening.has(cdp) || !cdp.onEvent) return;
    this.listening.add(cdp);
    cdp.onEvent((method, params, sessionId) => {
      if (method === 'Target.detachedFromTarget' && typeof params.sessionId === 'string') { this.sessions.delete(params.sessionId); this.connections.delete(params.sessionId); return; }
      if (!sessionId) return;
      for (const listener of this.sessions.get(sessionId)?.get(method) ?? []) listener(params as never);
    });
  }

  private session(cdp: BrowserCdp, sessionId: string): CdpLike {
    return {
      send: (method, params) => cdp.send(method, params, sessionId),
      on: (event, listener) => { const own = this.sessions.get(sessionId); if (own) own.set(event, [...own.get(event) ?? [], listener]); },
    };
  }
}

export interface SignedOut { site: string; cookies: number; databases: number }
/** Forgets the page's sign-in: its origin's local and session storage and IndexedDB (where Supabase and Firebase keep the session), and
 * every cookie of its site (the registrable domain, subdomains too, so an api. host's session goes with it) and of the app's own API site on
 * another ending that its fetch/XHR calls went to (appflowy.com's session lives on appflowy.cloud: kept, it signed the app back in
 * without a password, 2026-12-01), in the page's own browser context; then the page reloads signed out. Google is refused: the shared
 * browser's Google session is what the mailbox and every "Sign in with Google" use. */
async function signOutSite(cdp: BrowserCdp, target: string, sessionId: string): Promise<SignedOut> {
  const url = String(((await cdp.send('Target.getTargetInfo', { targetId: target })).targetInfo as { url?: string } | undefined)?.url ?? '');
  if (!/^https?:/.test(url)) throw new Error('The page to sign out is not a website: open the app in this tab first.');
  const site = registrableDomain(new URL(url).hostname);
  if (SHARED_SIGN_IN.has(site)) throw new Error('sign_out never signs the browser out of Google: the mailbox and every Google sign-in use that session.');
  const cleared = await cdp.send('Runtime.evaluate', { expression: CLEAR_STORAGE, awaitPromise: true, returnByValue: true }, sessionId);
  const answer = (cleared.result as { value?: { databases?: unknown; hosts?: unknown } } | undefined)?.value;
  const databases = Number(answer?.databases ?? 0) || 0;
  const apiSites = (Array.isArray(answer?.hosts) ? answer.hosts : []).filter((host): host is string => typeof host === 'string').map(host => registrableDomain(host));
  // Only the app's own API sites (the same name on another ending): the shared browser holds other vendors' sessions too (a Stripe or
  // Intercom widget the page calls), and signing those out would break their own connections.
  const sites = new Set([site, ...apiSites.filter(name => sameName(name, site))].filter(name => name && !SHARED_SIGN_IN.has(name)));
  const { cookies = [] } = await cdp.send('Network.getAllCookies', {}, sessionId) as { cookies?: Array<{ name: string; domain: string; path: string }> };
  const mine = cookies.filter(cookie => { const domain = cookie.domain.replace(/^\./, ''); return [...sites].some(name => domain === name || domain.endsWith(`.${name}`)); });
  for (const cookie of mine) await cdp.send('Network.deleteCookies', { name: cookie.name, domain: cookie.domain, path: cookie.path }, sessionId);
  await cdp.send('Page.reload', { ignoreCache: true }, sessionId);
  return { site, cookies: mine.length, databases };
}
/** Sites whose session the whole browser shares (the mailbox, every "Sign in with Google"): never signed out. */
const SHARED_SIGN_IN = new Set(['google.com', 'googleapis.com', 'gstatic.com', 'gmail.com', 'youtube.com']);
/** Two sites of one name on different endings (appflowy.com and appflowy.cloud). */
export const sameName = (a: string, b: string): boolean => a.split('.')[0] === b.split('.')[0];
/** Run in the page: empties its storage and deletes its IndexedDB databases (a deletion an open connection holds finishes as the reload
 * closes it); answers how many databases, and the hosts the page's own fetch/XHR calls went to. */
const CLEAR_STORAGE = `(async () => { try { localStorage.clear(); } catch {} try { sessionStorage.clear(); } catch {} let n = 0;
  try { for (const db of await indexedDB.databases()) if (db.name) { indexedDB.deleteDatabase(db.name); n++; } } catch {}
  let hosts = []; try { hosts = [...new Set(performance.getEntriesByType('resource').filter(e => e.initiatorType === 'fetch' || e.initiatorType === 'xmlhttprequest').map(e => new URL(e.name).hostname))]; } catch {}
  return { databases: n, hosts }; })()`;

/** The marker: none when there is none (or it is damaged); unknown when it cannot be read. */
async function readMarkerFile(file: string): Promise<Check<Marker | undefined>> {
  const text = await check('agent/computer/network-recordings', fs.readFile(file, 'utf8'), { absentAs: undefined });
  if (!text.known) return text;
  if (text.value === undefined) return knownAs(undefined);
  try {
    const marker = JSON.parse(text.value) as Partial<Marker>;
    return knownAs(typeof marker.hostPid === 'number' && typeof marker.startedAt === 'string' ? { hostPid: marker.hostPid, startedAt: marker.startedAt } : undefined);
  } catch { return knownAs(undefined); } // fallback-ok: damaged: no marker
}

// ── the worker's (and CLI's) side ──

const OLD_HOST = 'The running ClikCode browser is older than network recording. It picks it up when the browser next starts (it is recycled on its own).';

async function ask(stateDir: string, request: Record<string, unknown>, ms: number): Promise<Record<string, unknown>> {
  try {
    return await askHost(readHostJson(stateDir), request, ms, 'The browser host did not answer the recording request in time.');
  } catch (error) {
    if (error instanceof EgressNotServed) throw new Error(`The ClikCode browser host is not reachable (${error.message}). Open a URL with browser_use, or start the recording again, first.`);
    if (error instanceof Error && /egress name is lower-case|does not record network/.test(error.message)) throw new Error(OLD_HOST);
    throw error;
  }
}

export async function startRecording(stateDir: string, key: string, targets: readonly string[] = [], signOut?: string): Promise<{ startedAt: string; attached: number; already?: boolean; signedOut?: SignedOut }> {
  const answer = await ask(stateDir, { netrec: 'start', key, targets, ...(signOut ? { signOut } : {}) }, 30_000);
  return { startedAt: String(answer.startedAt ?? ''), attached: Number(answer.attached ?? 0), ...(answer.already ? { already: true } : {}), ...(answer.signedOut ? { signedOut: answer.signedOut as SignedOut } : {}) };
}

export async function stopRecording(stateDir: string, key: string): Promise<Trace> {
  const answer = await ask(stateDir, { netrec: 'stop', key }, 60_000);
  const trace = answer.trace as Trace | undefined;
  if (!trace || trace.version !== 1 || !Array.isArray(trace.calls)) throw new Error('The browser host gave no trace.');
  return trace;
}

/** Whether a recording for `key` was started by the browser host that runs now; unknown when the marker or the host's
 * record cannot be read (the host itself is then asked). */
async function markerRunning(stateDir: string, key: string): Promise<Check<boolean>> {
  const marker = await readMarkerFile(markerPath(stateDir, key));
  if (!marker.known || !marker.value) return marker.known ? knownAs(false) : marker;
  const host = await check('agent/computer/network-recordings', readHostJson(stateDir)(), { absentAs: '' });
  if (!host.known) return host;
  try { return knownAs((JSON.parse(host.value) as { pid?: unknown }).pid === marker.value.hostPid); } catch { return knownAs(false); } // fallback-ok: no host record: no host runs it
}

/** Whether a recording for `key` runs, for a hint: unknown is not said to run. */
export async function recordingRunning(stateDir: string, key: string): Promise<boolean> {
  const running = await markerRunning(stateDir, key);
  return running.known && running.value;
}

/** What the host says of the recording for `key` (nothing runs when no current host started one). */
export async function recordingStatus(stateDir: string, key: string): Promise<{ running: boolean; startedAt?: string; calls?: number; pages?: number }> {
  // A marker that cannot be read is not "nothing runs": the host is asked.
  const marker = await markerRunning(stateDir, key);
  if (marker.known && !marker.value) return { running: false };
  const answer = await ask(stateDir, { netrec: 'status', key }, 10_000);
  return answer.running === true ? { running: true, startedAt: String(answer.startedAt), calls: Number(answer.calls), pages: Number(answer.pages) } : { running: false };
}

/** A page this worker opened or adopted for `tab`: recorded too when a recording for that label runs. Cheap when none does. */
export async function joinRecording(stateDir: string, targetId: string | undefined | Promise<string | undefined>, tab?: string): Promise<void> {
  const key = recordingKey(tab);
  const marker = await markerRunning(stateDir, key);
  if (marker.known && !marker.value) return;
  const id = await targetId;
  if (id) await ask(stateDir, { netrec: 'attach', key, target: id }, 15_000).catch(quiet('agent/computer/network-recordings'));
}

/** Where a trace goes when no file is named: the computer state's own folder. */
export function defaultTracePath(stateDir: string, key: string, at = new Date()): string {
  return path.join(stateDir, 'computer', 'network-traces', `${key.replace(/[^\w.-]+/g, '_')}-${at.toISOString().replace(/[:.]/g, '-')}.json`);
}

export async function writeTrace(file: string, trace: Trace): Promise<string> {
  const resolved = path.resolve(file);
  await fs.mkdir(path.dirname(resolved), { recursive: true });
  await fs.writeFile(resolved, `${JSON.stringify(trace, null, 2)}\n`, { mode: 0o600 });
  return resolved;
}

const pathOf = (url: string): string => { try { const u = new URL(url); if (/^https?:$/.test(u.protocol)) return u.pathname; } catch { /* fail-open-ok: not a URL, so it is named as it is */ } return url.slice(0, 80); };

/** A trace in one line: how many calls, the sign-in calls and the credentials they set up. */
export function summarizeTrace(trace: Trace): string {
  const logins = trace.calls.map((call, index) => call.login ? `#${index} ${call.method} ${pathOf(call.url)}` : '').filter(Boolean);
  const auth = [...new Set(trace.calls.flatMap(call => call.auth.map(item => `${item.in} ${item.name}${item.scheme ? ` (${item.scheme})` : ''}`)))];
  return `${trace.calls.length} call${trace.calls.length === 1 ? '' : 's'} on ${trace.origin}${logins.length ? `; sign-in: ${logins.slice(0, 5).join(', ')}` : ''}${auth.length ? `; credentials: ${auth.slice(0, 8).join(', ')}` : ''}.`;
}
