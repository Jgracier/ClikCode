/** The live view of every tab of ClikCode's browser, served by the browser host for as long as the browser runs, on this computer (127.0.0.1),
 * on the user's Tailscale network when there is one, and on Funnel when that is on. There is no address without a ticket (view-tickets.ts):
 * a ticket opens the live view of one tab (or, from the user's own terminal, a list of every tab). The view is view-only until the user
 * takes the tab (tab-control.ts), which only a control ticket may (minted where the person is the one handed the tab: view-tickets.ts TicketGrant); the agent pauses while they hold it. Every ticket refused, watch and take-over is logged: who, when,
 * from what. Never the ticket and never what was typed. Nothing here answers a challenge: it only brings the user to the tab. */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import type { BrowserContext, Page } from 'playwright-core';
import { lifecycle, quiet, swallowed } from '../../runtime/lifecycle-log.js';
import { LiveView } from './handoff-live.js';
import { handoffPage, VIEWER_TAKEN_OVER } from './handoff-page.js';
import { clearDeskInfo, readDeskInfo, writeDeskInfo, type DeskInfo } from './handoff-desk-store.js';
import { bindingCookie, bindTicket, checkTicket, extendTicket, mayTake, sweepTickets, ticketBinding, TICKET_MAX_MS, type Ticket } from './view-tickets.js';
import { listTabStates, reclaimIfAbandoned, tidyTabStates, type TabState } from './tab-control.js';
import { allLanes, browserLane } from './browser-lane.js';
import type { Published } from './funnel.js';
import { allTabs, listedUrl, type TabView } from './tab-registry.js';
import { listNotices, type Notice } from './notices.js';
import { acceptWebSocket, type LiteSocket } from './ws-lite.js';

/** The port the desk asks for first, so the address survives a restart; the next ones are tried when it is taken. */
const DESK_PORT = 47_811;
const TIDY_EVERY_MS = 30_000;

function sameOrigin(origin: string | undefined, host: string | undefined): boolean {
  if (origin === undefined) return true;
  try { return new URL(origin).host === host; } catch { return false; } // fallback-ok: an origin that does not parse is refused
}

async function targetId(context: BrowserContext, page: Page): Promise<string | undefined> {
  const session = await context.newCDPSession(page);
  try { return ((await session.send('Target.getTargetInfo')) as { targetInfo: { targetId: string } }).targetInfo.targetId; }
  catch (error) { return swallowed('agent/computer/handoff-desk', error); }
  finally { await session.detach().catch(quiet('agent/computer/handoff-desk')); }
}
async function pagesById(contexts: readonly BrowserContext[]): Promise<Map<string, Page>> {
  const map = new Map<string, Page>();
  for (const context of contexts) for (const page of context.pages()) {
    if (page.isClosed()) continue;
    const id = await targetId(context, page);
    if (id) map.set(id, page);
  }
  return map;
}

/** What the list page is told about every agent tab: its id (the list's links name it), title and address without query, and what the agent asked for, if anything. */
export function deskTabs(tabs: readonly TabView[], states: readonly TabState[]): Array<{ id: string; title: string; url: string; name?: string; help?: string; holding?: boolean }> {
  const byId = new Map(states.map(state => [state.targetId, state]));
  return tabs.filter(tab => !tab.anchor).map(tab => {
    const url = listedUrl(tab.url ?? '');
    const state = byId.get(tab.id);
    return { id: tab.id, title: (tab.title || url || 'New tab').slice(0, 120), url: url.slice(0, 200), ...(tab.tab ? { name: tab.tab.slice(0, 60) } : {}), ...(state?.help ? { help: state.help.note ?? state.help.label } : {}), ...(state?.control ? { holding: true } : {}) };
  }).sort((a, b) => Number(Boolean(b.help)) - Number(Boolean(a.help)));
}

/** What the list page is told about each notice from a background program (`clikcode notify`). */
export function deskNotices(notices: readonly Notice[], now: number): Array<{ title: string; message: string; url?: string; minutes: number }> {
  return notices.map(notice => ({ title: notice.title, message: notice.message, ...(notice.url ? { url: notice.url } : {}), minutes: Math.max(0, Math.round((now - notice.createdAt) / 60_000)) }));
}

export function deskListPage(): string {
  return `<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><meta name="theme-color" content="#161b22">
<title>ClikCode desk</title>
<style>
html,body{margin:0;background:#0d1117;color:#f2f5f8;font:16px system-ui,-apple-system,sans-serif}
main{max-width:560px;margin:0 auto;padding:18px 14px 40px}
h1{font-size:18px;margin:6px 0 2px}#sub{color:#8b949e;font-size:14px;margin-bottom:14px}
a.item{display:block;text-decoration:none;color:inherit;background:#161b22;border:1px solid #30363d;border-radius:12px;padding:14px;margin:10px 0}
a.item:active{background:#21262d}
.notice{background:#161b22;border:1px solid #d29922;border-radius:12px;padding:14px;margin:10px 0}.notice a{color:#58a6ff;word-break:break-all}
.top{display:flex;justify-content:space-between;gap:10px;align-items:baseline}
.label{font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.kind.watch{background:#3fb950}
.kind{flex:none;font-size:12px;color:#0d1117;background:#d29922;border-radius:999px;padding:2px 9px}
.note{color:#c9d1d9;font-size:14px;margin-top:6px}.meta{color:#8b949e;font-size:13px;margin-top:6px}
#empty{color:#8b949e;padding:30px 0;text-align:center}
</style>
<main><h1>Agent browsers</h1><div id="sub" class="meta">Checking…</div><div id="notices"></div><div id="tabs"></div></main>
<script>
(() => {
const base = location.pathname.replace(/\\/$/, '');
const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text !== undefined) n.textContent = text; return n; };
let lastNotices = '';
const drawNotices = (notices) => {
  const key = JSON.stringify(notices);
  if (key === lastNotices) return;
  lastNotices = key;
  const box = document.getElementById('notices');
  box.textContent = '';
  for (const notice of notices) {
    const n = el('div', 'notice');
    n.append(el('div', 'label', notice.title), el('div', 'note', notice.message));
    if (notice.url && /^https?:/.test(notice.url)) { const a = el('a', '', notice.url); a.href = notice.url; a.rel = 'noreferrer'; n.append(a); }
    n.append(el('div', 'meta', 'Notice · ' + (notice.minutes < 1 ? 'just now' : notice.minutes + ' min')));
    box.append(n);
  }
};
let lastTabs = '';
const drawTabs = (tabs) => {
  const key = JSON.stringify(tabs);
  if (key === lastTabs) return;
  lastTabs = key;
  const box = document.getElementById('tabs');
  box.textContent = '';
  if (!tabs.length) box.append(el('div', 'meta', 'No agent tabs are open.'));
  for (const tab of tabs) {
    const a = el('a', 'item'); a.href = base + '/b/' + encodeURIComponent(tab.id) + '/';
    const top = el('div', 'top'); top.append(el('span', 'label', tab.title), el('span', tab.help ? 'kind' : 'kind watch', tab.help ? 'Asks for you' : tab.holding ? 'You have it' : 'Watch')); a.append(top);
    if (tab.help) a.append(el('div', 'note', tab.help));
    a.append(el('div', 'meta', (tab.name ? tab.name + ' · ' : '') + tab.url));
    box.append(a);
  }
};
const root = '/' + location.pathname.split('/')[1];
let bound = false;
const load = async () => {
  try {
    if (!bound) {
      const b = await fetch(root + '/bind', { method: 'POST', cache: 'no-store' });
      if (b.status === 403) { document.getElementById('sub').textContent = 'This link is already open in another browser. Ask for a new one at your computer.'; return; }
      bound = b.ok;
    }
    const [n, t] = await Promise.all([fetch(base + '/notices', { cache: 'no-store' }), fetch(base + '/tabs', { cache: 'no-store' })]);
    if (n.ok) drawNotices(await n.json());
    if (t.ok) { const tabs = await t.json(); drawTabs(tabs); document.getElementById('sub').textContent = tabs.some((x) => x.help) ? 'An agent asks for you. Tap a tab, then Take over.' : 'Tap a tab to watch it live. Take over when you want to click and type.'; }
  }
  catch (error) { document.getElementById('sub').textContent = 'Cannot reach this computer. Retrying…'; }
};
load(); setInterval(load, 4000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) load(); });
})();
</script></html>`;
}

interface DeskDeps {
  stateDir: string;
  /** Every address to listen on, all on one port; the first is the one shared (the tailnet address when there is one). */
  hosts: string[];
  context: BrowserContext;
  /** Other locally hosted browsers, such as separate persistent profiles. */
  contexts?: () => Promise<BrowserContext[]>;
  port?: number;
  now?: () => number;
  /** The agent tabs to list; the shared Chrome's own by default. */
  tabs?: () => Promise<TabView[] | undefined>;
  /** Publishes the port this desk listens on to the internet (funnel.ts `publishDesk`), or says why it cannot be. Absent: tailnet and loopback only. */
  publish?: (port: number, lane: string) => Promise<{ published: Published } | { why: string }>;
  /** Whether the person still wants it public: read each tidy, and a published desk turned off is withdrawn then. */
  stillPublic?: () => Promise<boolean>;
}

const GONE_TEXT = 'This link is not valid any more (it expired, or the agent closed it). Ask for a new one.';
const BOUND_TEXT = 'This link is already open in another browser. A link works in the one browser that opened it first; ask for a new one.';
/** The binding secret a request's cookies carry for this ticket, if any. */
function bindingOf(request: Pick<IncomingMessage, 'headers'>, id: string): string | undefined {
  const name = `${bindingCookie(id)}=`;
  for (const part of String(request.headers.cookie ?? '').split(';')) { const kv = part.trim(); if (kv.startsWith(name)) return kv.slice(name.length); }
  return undefined;
}
/** The cookie that binds a ticket to this browser: HttpOnly, SameSite=Strict, Secure when the request came over HTTPS (Funnel/serve, our own loopback
 * proxy, says so); a plain-HTTP tailnet or loopback address could not keep a Secure cookie. Path / so it is not keyed by the ticket. */
export function bindingSetCookie(request: Pick<IncomingMessage, 'headers'> & { socket: { remoteAddress?: string | undefined } }, id: string, secret: string): string {
  const https = LOOPBACK.test(request.socket.remoteAddress ?? '') && String(request.headers['x-forwarded-proto'] ?? '').split(',').at(-1)!.trim() === 'https';
  return `${bindingCookie(id)}=${secret}; Path=/; Max-Age=${Math.round(TICKET_MAX_MS / 1000)}; HttpOnly; SameSite=Strict${https ? '; Secure' : ''}`;
}
const LOOPBACK = /^(?:127\.|::1$|::ffff:127\.)/;
/** Who is looking, for the log: a short device description and where the request came from. Never a ticket, never input.
 * `from` is the socket's peer. Only a peer on loopback is a proxy of this computer's own (Tailscale Funnel/serve), and only the last
 * X-Forwarded-For entry is the one that proxy wrote; every earlier entry, and the header from any other peer, is what the client said. */
export function viewerOf(request: Pick<IncomingMessage, 'headers'> & { socket: { remoteAddress?: string | undefined } }): { device: string; from: string } {
  const agent = String(request.headers['user-agent'] ?? '').replace(/[^\x20-\x7e]/g, '').slice(0, 90);
  const peer = request.socket.remoteAddress ?? '';
  const via = LOOPBACK.test(peer) ? String(request.headers['x-forwarded-for'] ?? '').split(',').at(-1)!.trim().slice(0, 45) : '';
  return { device: agent || 'unknown device', from: via || peer || 'unknown' };
}

/** Serve the live views until `stop()`. Resolves once it listens; undefined when no port could be taken. */
export async function startHandoffDesk(deps: DeskDeps): Promise<{ readonly base: string; stop(): Promise<void> } | undefined> {
  const { stateDir, context } = deps;
  const livePages = async () => pagesById([context, ...await deps.contexts?.() ?? []]);
  const now = deps.now ?? Date.now;
  const views = new Map<string, { socket: LiteSocket; view: LiveView }>();
  const host = deps.hosts[0]!;
  const listTabs = deps.tabs ?? (() => allTabs(stateDir, { now: now() }));
  const lane = browserLane();

  /** The ticket a request presents (the first path segment), from this lane or, for a link made by another lane's host, that lane's. */
  const ticketOf = async (request: IncomingMessage): Promise<{ ticket: Ticket; rest: string } | { refused: 'unknown' | 'expired'; sibling?: string; rest: string }> => {
    const [, first, rest] = /^\/([^/?]+)(\/[^?]*)?/.exec(request.url ?? '/') ?? [];
    const path = rest ?? '/';
    if (!first) return { refused: 'unknown', rest: path };
    const own = await checkTicket(stateDir, first, now(), lane);
    if ('ticket' in own) return { ticket: own.ticket, rest: path };
    // A link made by another lane's host (the connector loop's, say) reaches this one when the address is shared: it is sent on to the host that holds it.
    for (const other of await allLanes(stateDir)) {
      if (other === lane) continue;
      if (!('ticket' in await checkTicket(stateDir, first, now(), other))) continue;
      const info = await readDeskInfo(stateDir, undefined, other);
      if (info) return { refused: own.refused, sibling: `${info.public ?? `http://${info.host}:${info.port}`}${request.url}`, rest: path };
    }
    return { refused: own.refused, rest: path };
  };
  /** The tab a path asks for, when this ticket may see it. */
  const tabFor = (ticket: Ticket, rest: string): { id: string; tail: string } | undefined => {
    if (ticket.scope.kind === 'tab') return { id: ticket.scope.targetId, tail: rest };
    const m = /^\/b\/([A-Fa-f0-9]{8,64})(\/.*)?$/.exec(rest);
    return m ? { id: m[1]!, tail: m[2] ?? '/' } : undefined;
  };

  const onRequest = (request: IncomingMessage, response: ServerResponse): void => {
    void (async () => {
      const got = await ticketOf(request);
      if (!('ticket' in got)) {
        if (got.sibling && request.method === 'GET') { response.writeHead(307, { location: got.sibling, 'cache-control': 'no-store' }).end(); lifecycle('handoff.desk.sent-to-lane', { from: lane }); return; }
        lifecycle('view.refused', { lane, why: got.refused, ...viewerOf(request) });
        response.writeHead(got.refused === 'expired' ? 410 : 404, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' }).end(GONE_TEXT);
        return;
      }
      const { ticket, rest } = got;
      response.setHeader('cache-control', 'no-store');
      // The first browser to redeem a ticket binds it; every other browser is refused on every path, and that is logged.
      const binding = await ticketBinding(stateDir, ticket, bindingOf(request, ticket.id), lane);
      const refuseBound = (): void => { lifecycle('view.refused', { lane, why: 'bound-elsewhere', ticket: ticket.id, by: ticket.by, ...viewerOf(request) }); response.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' }).end(BOUND_TEXT); };
      if (binding === 'elsewhere') { refuseBound(); return; }
      if (rest === '/bind' && request.method === 'POST') {
        // Only the page's own script binds (a link preview or prefetch that only GETs the page does not), and only from this origin.
        if (!sameOrigin(request.headers.origin, request.headers.host) || request.headers.origin === undefined) { response.writeHead(403).end(); return; }
        if (binding === 'mine') { response.writeHead(204).end(); return; }
        const secret = await bindTicket(stateDir, ticket, lane);
        if (!secret) { refuseBound(); return; }
        lifecycle('view.ticket.bound', { lane, ticket: ticket.id, by: ticket.by, ...viewerOf(request) });
        response.writeHead(204, { 'set-cookie': bindingSetCookie(request, ticket.id, secret) }).end();
        return;
      }
      if (request.method !== 'GET') { response.writeHead(404).end(); return; }
      // Unbound, a ticket shows only its page (no data in it); the page binds first, and everything it then reads needs the binding.
      const bound = binding === 'mine';
      const asked = request.headers.host ?? '';
      const socketOrigin = /^[\w.:[\]-]{1,80}$/.test(asked) ? ` ws://${asked}` : '';
      const csp = `default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src blob: data:; connect-src 'self'${socketOrigin}`;
      const html = { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': csp };
      if (ticket.scope.kind === 'all') {
        if (rest === '/') { response.writeHead(200, html).end(deskListPage()); return; }
        if (!bound && rest !== '/') { response.writeHead(403).end(); return; }
        if (rest === '/notices') { response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(deskNotices(await listNotices(stateDir), now()))); return; }
        if (rest === '/tabs') { response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(deskTabs(await listTabs() ?? [], await listTabStates(stateDir, lane)))); return; }
      }
      const tab = tabFor(ticket, rest);
      if (!tab) { response.writeHead(404).end(); return; }
      const known = (await listTabs() ?? []).some(t => t.id === tab.id && !t.anchor);
      if (!known) { response.writeHead(410, { 'content-type': 'text/plain; charset=utf-8' }).end('This tab is closed.'); return; }
      if (!bound && tab.tail !== '/') { response.writeHead(403).end(); return; }
      if (tab.tail === '/ping') { response.writeHead(204).end(); return; }
      if (tab.tail === '/') {
        response.writeHead(200, html).end(handoffPage());
        return;
      }
      response.writeHead(404).end();
    })().catch(error => { quiet('agent/computer/handoff-desk')(error); if (!response.headersSent) response.writeHead(500); response.end(); });
  };

  /** One viewer per ticket: a reload or a second window of the same browser takes over from the one before (another browser is refused: the ticket is bound). */
  const takeOver = async (key: string): Promise<void> => {
    const before = views.get(key);
    views.delete(key);
    if (before) lifecycle('view.watch.replaced', { lane, ticket: key.slice(0, 12) });
    before?.socket.close(VIEWER_TAKEN_OVER);
    await before?.view.stop();
  };

  const onUpgrade = (request: IncomingMessage, socket: Duplex, head: Buffer): void => {
    void (async () => {
      const got = await ticketOf(request);
      if (!('ticket' in got)) { lifecycle('view.refused', { lane, why: got.refused, socket: true, ...viewerOf(request) }); socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n'); return; }
      const { ticket, rest } = got;
      const binding = await ticketBinding(stateDir, ticket, bindingOf(request, ticket.id), lane);
      if (binding !== 'mine') { lifecycle('view.refused', { lane, why: binding === 'elsewhere' ? 'bound-elsewhere' : 'not-bound', socket: true, ticket: ticket.id, by: ticket.by, ...viewerOf(request) }); socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); return; }
      const tab = tabFor(ticket, rest);
      if (!tab || tab.tail !== '/live') { socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n'); return; }
      const page = (await livePages()).get(tab.id);
      if (!page) { socket.end('HTTP/1.1 410 Gone\r\nConnection: close\r\n\r\n'); return; }
      const accepted = acceptWebSocket(request, socket, head, { allowOrigin: origin => sameOrigin(origin, request.headers.host) });
      if (!accepted) return;
      await takeOver(ticket.id);
      const who = viewerOf(request);
      const startedAt = now();
      const view = new LiveView(page, accepted, () => undefined, () => { void extendTicket(stateDir, ticket, now(), lane); }, { watch: true, control: { stateDir, targetId: tab.id, lane, viewer: `${who.device.slice(0, 40)} ticket ${ticket.id}`, mayTake: mayTake(ticket) } });
      views.set(ticket.id, { socket: accepted, view });
      lifecycle('view.watch.start', { lane, ticket: ticket.id, tab: tab.id, by: ticket.by, grant: mayTake(ticket) ? 'control' : 'watch', ...who });
      accepted.onClose(() => { if (views.get(ticket.id)?.socket === accepted) views.delete(ticket.id); lifecycle('view.watch.end', { lane, ticket: ticket.id, tab: tab.id, seconds: Math.round((now() - startedAt) / 1000) }); });
      // A closed tab leaves a still picture: the viewer's page reads the close and says so.
      page.once('close', () => accepted.close(1001));
      await view.start();
    })().catch(error => { quiet('agent/computer/handoff-desk')(error); socket.destroy(); });
  };

  const listenOn = (server: Server, port: number, address: string): Promise<boolean> => new Promise(resolve => {
    const failed = (): void => { resolve(false); };
    server.once('error', failed);
    server.listen(port, address, () => { server.off('error', failed); resolve(true); });
  });
  const close = (servers: readonly Server[]): void => { for (const server of servers) { server.close(); server.closeAllConnections(); } };
  /** Every address on one port, so the addresses differ only by host; a port one of them cannot take is given up for all. */
  const listenAll = async (want: number): Promise<{ servers: Server[]; port: number } | undefined> => {
    const servers: Server[] = [];
    let port = want;
    for (const address of deps.hosts) {
      const server = createServer(onRequest);
      server.on('upgrade', onUpgrade);
      if (!await listenOn(server, port, address)) { close(servers); return undefined; }
      servers.push(server);
      port = (server.address() as AddressInfo).port;
    }
    return { servers, port };
  };
  let bound: { servers: Server[]; port: number } | undefined;
  for (const port of deps.port !== undefined ? [deps.port] : [DESK_PORT, DESK_PORT + 1, DESK_PORT + 2, 0]) if ((bound = await listenAll(port))) break;
  if (!bound) return undefined;
  const { servers, port } = bound;
  // Published before the address is written, so whoever reads it never holds an address that is not yet true.
  const outcome = deps.publish ? await deps.publish(port, lane).catch((error: unknown) => ({ why: `Publishing failed: ${error instanceof Error ? error.message.slice(0, 120) : 'unknown error'}` })) : undefined;
  let published = outcome && 'published' in outcome ? outcome.published : undefined;
  let publicWhy = outcome && 'why' in outcome ? outcome.why : undefined;
  if (publicWhy) lifecycle('handoff.desk.not-public', { lane, why: publicWhy });
  const info = (): DeskInfo => ({ pid: process.pid, host, port, hosts: [...deps.hosts], lane, ...(published ? { public: published.base } : {}), ...(publicWhy ? { publicWhy } : {}) });
  await writeDeskInfo(stateDir, info());
  const tidy = async (): Promise<void> => {
    if (published && deps.stillPublic && !await deps.stillPublic()) {
      const was = published;
      published = undefined;
      publicWhy = 'public links were turned off';
      await writeDeskInfo(stateDir, info());
      await was.stop();
      lifecycle('handoff.desk.withdrawn', { lane });
    }
    await sweepTickets(stateDir, now(), lane);
    const pages = await livePages();
    await tidyTabStates(stateDir, new Set(pages.keys()), now(), lane);
    // A viewer that went away without giving the tab back loses it, so the agent is told and goes on.
    for (const state of await listTabStates(stateDir, lane)) if (state.control) await reclaimIfAbandoned(stateDir, state.targetId, pages.get(state.targetId)?.url(), now(), lane);
  };
  const timer = setInterval(() => { void tidy().catch(quiet('agent/computer/handoff-desk')); }, TIDY_EVERY_MS);
  timer.unref();
  lifecycle('handoff.desk.up', { hosts: deps.hosts, port, lane, public: Boolean(published) });
  return {
    get base() { return published?.base ?? `http://${host}:${port}`; },
    async stop() {
      clearInterval(timer);
      for (const { socket, view } of views.values()) { socket.close(1001); await view.stop().catch(quiet('agent/computer/handoff-desk')); }
      views.clear();
      await clearDeskInfo(stateDir, process.pid);
      await published?.stop().catch(quiet('agent/computer/handoff-desk'));
      close(servers);
    },
  };
}
