/** Egress contexts owned by the browser host, the process that owns Chrome and outlives every worker. It keeps the ssh tunnels and one
 * browser context per egress for its whole life, so a vendor's sign-in on an egress survives the worker that made it: keygrab in the loop
 * and an agent's MCP server (another process) share one context and its cookies.
 *
 * Why the host, and why raw CDP: Playwright makes its own contexts with `disposeOnDetach: true` (Chrome drops them when the connection that
 * made them closes), so a context a worker made died with that worker. The host makes them with `Target.createBrowserContext` and
 * `disposeOnDetach: false` over its own browser-level CDP socket; they last until Chrome exits (a recycle starts a new host, which makes
 * them again on the first request). Workers ask over a local socket named in host.json, get the context's id, and open pages in it with
 * `Target.createTarget` (browser.ts). */
import { createServer, connect as netConnect, type Server } from 'node:net';
import fs from 'node:fs/promises';
import path from 'node:path';
import { lifecycle, quiet } from '../../runtime/lifecycle-log.js';
import { laneDir } from './browser-lane.js';
import { egressServer, tunnelManager, type TunnelManager } from './egress.js';

/** What the host needs of Chrome: browser-level CDP commands. */
export interface BrowserCdp {
  /** A command to the browser, or with `sessionId` to a target attached with `Target.attachToTarget {flatten: true}`. */
  send(method: string, params?: Record<string, unknown>, sessionId?: string): Promise<Record<string, unknown>>;
  /** Every event Chrome sends on this connection (a target's carry its session id); answers the unsubscribe. */
  onEvent?(listener: CdpEventListener): () => void;
}
export type CdpEventListener = (method: string, params: Record<string, unknown>, sessionId: string | undefined) => void;

export interface HostedContext { id: string; server: string }

/** One CDP cookie as Chrome reports it (and accepts it back). */
export type SavedCookie = Record<string, unknown> & { name: string; domain: string; expires?: number };
/** Where an egress's cookies are kept between Chrome's lives. */
export interface CookieStore { load(name: string): Promise<SavedCookie[]>; save(name: string, cookies: SavedCookie[]): Promise<void> }

/** How long a kept cookie is trusted when the site gave it no expiry, and how often a live context is written down. */
export const COOKIE_KEEP_S = 30 * 24 * 3_600;
export const COOKIE_SAVE_MS = 90_000;

/** The cookies worth putting back into a new context: those not expired. Session cookies (no expiry) are kept for COOKIE_KEEP_S from `nowS`. */
export function cookiesToRestore(saved: readonly SavedCookie[], nowS = Date.now() / 1000): SavedCookie[] {
  return saved.filter(c => typeof c.name === 'string' && typeof c.domain === 'string' && (c.expires === undefined || c.expires <= 0 || c.expires > nowS))
    .map(c => (c.expires === undefined || c.expires <= 0) ? { ...c, expires: Math.floor(nowS + COOKIE_KEEP_S) } : c);
}

/** The egress's cookies on disk (`computer/egress-cookies/<name>.json`, 0600 in a 0700 folder: they hold the vendor sign-ins and the captcha vendors' trust cookies). */
export function fileCookieStore(stateDir: string): CookieStore {
  const dir = path.join(laneDir(stateDir), 'egress-cookies');
  const file = (name: string): string => path.join(dir, `${name}.json`);
  return {
    async load(name) {
      try { const parsed = JSON.parse(await fs.readFile(file(name), 'utf8')) as unknown; return Array.isArray(parsed) ? parsed.filter((c): c is SavedCookie => !!c && typeof c === 'object' && typeof (c as SavedCookie).name === 'string') : []; }
      catch { return []; } // fallback-ok: no kept cookies yet (or an unreadable file): the context starts cold, as it always did
    },
    async save(name, cookies) {
      await fs.mkdir(dir, { recursive: true, mode: 0o700 });
      const tmp = `${file(name)}.${process.pid}.tmp`;
      await fs.writeFile(tmp, JSON.stringify(cookies), { mode: 0o600 });
      await fs.rename(tmp, file(name));
    },
  };
}

/** The host's egress contexts: made on first request, reused while their proxy is current and Chrome still has them. */
export class EgressContexts {
  private readonly held = new Map<string, Promise<HostedContext>>();
  private timer: ReturnType<typeof setInterval> | undefined;
  /** `store`: where each egress's cookies are kept, so a context made after Chrome restarted is not cold: Google's, Cloudflare's, AWS WAF's and
   * hCaptcha's judgement of a browser rides on the cookies it keeps, and a context that began empty on every restart was judged as a new visitor each time. */
  constructor(private readonly cdp: () => Promise<BrowserCdp>, private readonly server: (name: string) => Promise<string | undefined>, private readonly store?: CookieStore) {}

  ensure(name: string): Promise<HostedContext> {
    const previous = this.held.get(name);
    const next = (async (): Promise<HostedContext> => {
      const old = await previous?.catch(quiet('agent/computer/egress-host'));
      const server = await this.server(name);
      if (!server) throw new Error(`"${name}" is this computer's own connection: it needs no context.`);
      const cdp = await this.cdp();
      if (old && old.server === server && await this.exists(cdp, old.id)) return old;
      // A tunnel started again listens on a new port: pages on the old context could reach nothing, so it goes.
      if (old) await cdp.send('Target.disposeBrowserContext', { browserContextId: old.id }).catch(quiet('agent/computer/egress-host'));
      const made = await cdp.send('Target.createBrowserContext', { disposeOnDetach: false, proxyServer: server });
      const id = typeof made.browserContextId === 'string' ? made.browserContextId : '';
      if (!id) throw new Error('Chrome did not make the egress context.');
      const restored = this.store ? cookiesToRestore((await this.store.load(name).catch(quiet('agent/computer/egress-host'))) ?? []) : [];
      if (restored.length) await cdp.send('Storage.setCookies', { cookies: restored, browserContextId: id }).catch(quiet('agent/computer/egress-host'));
      lifecycle('browser.egress.context', { egress: name, host: true, cookies: restored.length });
      this.keepWriting();
      return { id, server };
    })();
    // One request at a time per egress: a second waits for the first and reuses what it made.
    this.held.set(name, next);
    next.catch(() => { if (this.held.get(name) === next) this.held.delete(name); });
    return next;
  }

  /** Writes every live context's cookies down. A context with none yet is not written over what was kept. */
  async flush(): Promise<void> {
    if (!this.store) return;
    for (const [name, held] of [...this.held]) {
      try {
        const { id } = await held;
        const got = await (await this.cdp()).send('Storage.getCookies', { browserContextId: id });
        const cookies = Array.isArray(got.cookies) ? (got.cookies as SavedCookie[]) : [];
        if (cookies.length) await this.store.save(name, cookies);
      } catch (error) { quiet('agent/computer/egress-host')(error); }
    }
  }

  private keepWriting(): void {
    if (!this.store || this.timer) return;
    this.timer = setInterval(() => { void this.flush(); }, COOKIE_SAVE_MS);
    this.timer.unref?.();
  }

  /** Opens a page at `url` in the egress's context; its target id. */
  async openPage(name: string, url: string): Promise<string | undefined> {
    const { id } = await this.ensure(name);
    const made = await (await this.cdp()).send('Target.createTarget', { url, browserContextId: id });
    return typeof made.targetId === 'string' ? made.targetId : undefined;
  }

  private async exists(cdp: BrowserCdp, id: string): Promise<boolean> {
    const listed = await cdp.send('Target.getBrowserContexts').catch(quiet('agent/computer/egress-host'));
    return Array.isArray(listed?.browserContextIds) ? (listed.browserContextIds as unknown[]).includes(id) : true;
  }
}

/** A browser-level CDP connection over Chrome's own debugging socket (DevToolsActivePort), with no page attached: the host's
 * Playwright context is a persistent one, which has no Browser to open a browser session on. Reconnects when it closed. */
export function rawBrowserCdp(profile: string): () => Promise<BrowserCdp> {
  let open: Promise<BrowserCdp> | undefined;
  // Listeners outlive a reconnect; the sessions they were for do not (Chrome ends them with the socket).
  const listeners = new Set<CdpEventListener>();
  return () => {
    open ??= (async () => {
      const [port, route] = (await fs.readFile(path.join(profile, 'DevToolsActivePort'), 'utf8')).split('\n');
      const socket = new WebSocket(`ws://127.0.0.1:${Number(port)}${route?.trim()}`);
      await new Promise<void>((resolve, reject) => { socket.addEventListener('open', () => resolve(), { once: true }); socket.addEventListener('error', () => reject(new Error('Could not reach Chrome\'s debugging socket.')), { once: true }); });
      let next = 0;
      const waiting = new Map<number, { resolve(value: Record<string, unknown>): void; reject(error: Error): void }>();
      socket.addEventListener('message', event => {
        let message: { id?: number; result?: Record<string, unknown>; error?: { message?: string }; method?: string; params?: Record<string, unknown>; sessionId?: string };
        try { message = JSON.parse(String(event.data)) as typeof message; } catch { return; } // fallback-ok: a frame that is not JSON answers nothing
        if (message.id === undefined && typeof message.method === 'string') {
          for (const listener of listeners) { try { listener(message.method, message.params ?? {}, message.sessionId); } catch { /* fail-open-ok: one listener's fault is its own */ } }
          return;
        }
        const pending = message.id !== undefined ? waiting.get(message.id) : undefined;
        if (!pending) return;
        waiting.delete(message.id!);
        if (message.error) pending.reject(new Error(message.error.message ?? 'CDP error')); else pending.resolve(message.result ?? {});
      });
      socket.addEventListener('close', () => { open = undefined; for (const pending of waiting.values()) pending.reject(new Error('Chrome\'s debugging socket closed.')); waiting.clear(); });
      return {
        send: (method, params = {}, sessionId) => new Promise((resolve, reject) => {
          const id = ++next;
          waiting.set(id, { resolve, reject });
          socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
          setTimeout(() => { if (waiting.delete(id)) reject(new Error(`Chrome did not answer ${method} in time.`)); }, 20_000).unref?.();
        }),
        onEvent: listener => { listeners.add(listener); return () => { listeners.delete(listener); }; },
      };
    })();
    open.catch(() => { open = undefined; }); // fallback-ok: cleanup: the caller gets the rejection; this only lets the next ask connect again
    return open;
  };
}

/** The socket the host serves egress requests on (one per host process, named in host.json). */
export function egressSocketPath(stateDir: string, pid = process.pid): string {
  return process.platform === 'win32' ? `\\\\.\\pipe\\clikcode-egress-${pid}` : path.join(laneDir(stateDir), `egress-${pid}.sock`);
}

/** Opens (or finds) the separate persistent profile `name` and answers with its Chrome's local debugging port. `egress` (a name, or
 * `home`) changes the way out the profile keeps; left out, it keeps the one it has. */
export type SeparateProfileOpener = (name: string, egress?: string) => Promise<{ port: number; egress?: string }>;

/** Serves `{"egress":"<name>"}` lines with `{"id":"<browserContextId>","server":"..."}`, and `{"profile":"<name>"}` lines (optionally
 * with `"egress"`) with `{"port":<n>}`; either may be `{"error":"..."}`. */
/** Other requests the host's socket answers: `{netrec: ...}` lines go to the network recordings (network-recordings.ts). */
export type HostRequestHandler = (asked: Record<string, unknown>) => Promise<unknown>;

export async function serveEgress(socketPath: string, contexts: Pick<EgressContexts, 'ensure'>, openProfile?: SeparateProfileOpener, netrec?: HostRequestHandler, videorec?: HostRequestHandler): Promise<{ stop(): Promise<void> }> {
  if (process.platform !== 'win32') await fs.unlink(socketPath).catch(quiet('agent/computer/egress-host'));
  const server: Server = createServer(client => {
    let buffer = '';
    // One request per connection: the first line is answered and the connection ended; whatever follows it is not read (a second line
    // used to start a second ensure and a second end on a socket already ending).
    const onData = (chunk: Buffer | string): void => {
      buffer += String(chunk);
      const end = buffer.indexOf('\n');
      if (end < 0) { if (buffer.length > 4_096) client.destroy(); return; }
      client.off('data', onData);
      let asked: { egress?: unknown; profile?: unknown; netrec?: unknown; videorec?: unknown } = {};
      try { asked = JSON.parse(buffer.slice(0, end)) as typeof asked; } catch { asked = {}; } // fallback-ok: a request that is not JSON names nothing and is refused below
      buffer = '';
      const answer = (work: Promise<unknown>): void => void work.then(
        held => client.end(`${JSON.stringify(held)}\n`),
        (error: unknown) => client.end(`${JSON.stringify({ error: (error instanceof Error ? error.message : String(error)).slice(0, 300) })}\n`),
      );
      if (asked !== null && typeof asked === 'object' && asked.netrec !== undefined) {
        if (!netrec) { client.end(`${JSON.stringify({ error: 'This browser host does not record network calls.' })}\n`); return; }
        answer(netrec(asked as Record<string, unknown>));
        return;
      }
      if (asked !== null && typeof asked === 'object' && asked.videorec !== undefined) {
        answer(videorec ? videorec(asked as Record<string, unknown>) : Promise.reject(new Error('Restart the browser host to enable video recording.')));
        return;
      }
      const forProfile = asked !== null && typeof asked === 'object' && asked.profile !== undefined;
      const name = String((forProfile ? asked.profile : asked?.egress) ?? '');
      if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(name)) { client.end(`${JSON.stringify({ error: `${forProfile ? 'A profile' : 'An egress'} name is lower-case letters, digits and dashes.` })}\n`); return; }
      if (forProfile && !openProfile) { client.end(`${JSON.stringify({ error: 'This browser host does not open separate profiles.' })}\n`); return; }
      const through = forProfile && asked.egress !== undefined ? String(asked.egress) : undefined;
      if (through !== undefined && !/^[a-z0-9][a-z0-9-]{0,31}$/.test(through)) { client.end(`${JSON.stringify({ error: 'An egress name is lower-case letters, digits and dashes.' })}\n`); return; }
      answer(forProfile ? openProfile!(name, through) : contexts.ensure(name));
    };
    client.on('data', onData);
    client.on('error', quiet('agent/computer/egress-host'));
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(socketPath, () => { server.off('error', reject); resolve(); }); });
  if (process.platform !== 'win32') await fs.chmod(socketPath, 0o600).catch(quiet('agent/computer/egress-host'));
  return {
    stop: async () => {
      await new Promise<void>(resolve => server.close(() => resolve()));
      if (process.platform !== 'win32') await fs.unlink(socketPath).catch(quiet('agent/computer/egress-host'));
    },
  };
}

/** The host's egress service: tunnels, contexts and the socket. */
export async function startEgressService(stateDir: string, profile: string, tunnels: TunnelManager = tunnelManager(stateDir), openProfile?: SeparateProfileOpener, videorec?: HostRequestHandler): Promise<{ socket: string; contexts: EgressContexts; stop(): Promise<void> }> {
  const cdp = rawBrowserCdp(profile);
  const contexts = new EgressContexts(cdp, name => egressServer(stateDir, name, tunnels), fileCookieStore(stateDir));
  const socket = egressSocketPath(stateDir);
  const { HostRecordings } = await import('./network-recordings.js');
  const { readTabRecords } = await import('./tab-registry.js');
  const profiles = new Map<string, ReturnType<typeof rawBrowserCdp>>();
  const recordings = new HostRecordings(stateDir, async target => {
    const name = target ? (await readTabRecords(stateDir)).find(record => record.id === target)?.profile : undefined;
    if (!name) return cdp();
    if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(name)) throw new Error('Invalid browser profile.');
    let connection = profiles.get(name);
    if (!connection) { connection = rawBrowserCdp(path.join(laneDir(stateDir), 'profiles', name)); profiles.set(name, connection); }
    return connection();
  });
  await recordings.clearStale();
  const served = await serveEgress(socket, contexts, openProfile, asked => recordings.handle(asked), videorec);
  return { socket, contexts, stop: async () => { await contexts.flush().catch(quiet('agent/computer/egress-host')); await served.stop(); tunnels.closeAll(); } };
}

/** Thrown when no host of this build serves egress contexts (an older host, or none): the caller may make its own context instead. */
export class EgressNotServed extends Error {}

type HostFileReader = () => Promise<string>;
export const readHostJson = (stateDir: string): HostFileReader => () => fs.readFile(path.join(laneDir(stateDir), 'host.json'), 'utf8');

/** One request line to the host's socket and its one JSON answer. */
export async function askHost(readHostFile: HostFileReader, request: Record<string, unknown>, ms: number, late: string): Promise<Record<string, unknown>> {
  let socketPath: string | undefined;
  // No host.json: no host serves it. One that cannot be read is not 'not served': its error stands.
  const text = await readHostFile().catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return '{}'; throw error; });
  try { socketPath = (JSON.parse(text) as { egressSocket?: unknown }).egressSocket as string | undefined; } catch { socketPath = undefined; }
  if (typeof socketPath !== 'string' || !socketPath) throw new EgressNotServed('The browser host does not serve egress contexts.');
  return new Promise<Record<string, unknown>>((resolve, reject) => {
    const client = netConnect(socketPath!);
    client.setEncoding('utf8');
    let reply = '';
    let connected = false;
    const timer = setTimeout(() => { client.destroy(); reject(new Error(late)); }, ms);
    client.once('connect', () => { connected = true; client.write(`${JSON.stringify(request)}\n`); });
    client.on('data', chunk => { reply += String(chunk); });
    client.once('end', () => {
      clearTimeout(timer);
      let answer: Record<string, unknown>;
      try { answer = JSON.parse(reply.trim()) as Record<string, unknown>; } catch { reject(new Error('The browser host gave no answer.')); return; }
      if (typeof answer.error === 'string' && answer.error) reject(new Error(answer.error));
      else resolve(answer);
    });
    client.once('error', error => { clearTimeout(timer); reject(connected ? error : new EgressNotServed(`The browser host does not serve egress contexts (${(error as NodeJS.ErrnoException).code ?? error.message}).`)); });
  });
}

/** Asks the browser host for the context of `name`. */
export async function requestHostedContext(stateDir: string, name: string, readHostFile: HostFileReader = readHostJson(stateDir), ms = 30_000): Promise<HostedContext> {
  const answer = await askHost(readHostFile, { egress: name }, ms, `The browser host did not open the egress "${name}" in time.`);
  if (typeof answer.id === 'string' && answer.id && typeof answer.server === 'string' && answer.server) return { id: answer.id, server: answer.server };
  throw new Error('The browser host gave no egress context.');
}

/** Asks the browser host to open (or find) the separate persistent profile `name`; answers its Chrome's local debugging port. */
export async function requestSeparateProfile(stateDir: string, name: string, readHostFile: HostFileReader = readHostJson(stateDir), ms = 60_000, egress?: string): Promise<number> {
  const answer = await askHost(readHostFile, { profile: name, ...(egress !== undefined ? { egress } : {}) }, ms, `The browser host did not open the profile "${name}" in time.`);
  if (!(typeof answer.port === 'number' && Number.isInteger(answer.port) && answer.port > 0)) throw new Error('The browser host gave no profile port.');
  // A host from before profile egress opens the profile on home and says nothing of an egress: not what was asked.
  if (egress !== undefined && egress !== 'home' && answer.egress !== egress) throw new Error('The running ClikCode browser is older than profiles on an egress. They work once it restarts, which it does on its own when it is recycled or next started.');
  return answer.port;
}
