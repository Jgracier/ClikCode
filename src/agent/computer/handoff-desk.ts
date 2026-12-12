/** The handoff desk: one address for every tab of ClikCode's browser, served by the browser host for as long as the browser runs,
 * on this computer (127.0.0.1) and on the user's Tailscale network when there is one. It lists the tabs that wait on the user
 * (a CAPTCHA, a code, a sign-in) first, then every other agent tab, and opens the live view of any of them. The address
 * never changes, a link to one tab works until the user taps Done (reloads and reconnects included), and the tab itself is
 * held open meanwhile (handoff-desk-store.ts). Nothing here answers a challenge: it only brings the user to it quickly. */
import { timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import type { BrowserContext, Page } from 'playwright-core';
import { lifecycle, quiet, swallowed } from '../../runtime/lifecycle-log.js';
import { LiveView } from './handoff-live.js';
import { handoffPage, VIEWER_TAKEN_OVER } from './handoff-page.js';
import { clearDeskInfo, deskToken, retiredDeskTokens, finishDeskItem, listDeskItems, readDeskInfo, tidyDesk, writeDeskInfo, type DeskInfo, type DeskItem } from './handoff-desk-store.js';
import { allLanes, browserLane } from './browser-lane.js';
import type { Published } from './funnel.js';
import { allTabs, listedUrl, type TabView } from './tab-registry.js';
import { listNotices, type Notice } from './notices.js';
import { acceptWebSocket, type LiteSocket } from './ws-lite.js';

/** The port the desk asks for first, so the address survives a restart; the next ones are tried when it is taken. */
const DESK_PORT = 47_811;
const TIDY_EVERY_MS = 60_000;

function sameToken(a: string, b: string): boolean {
  return a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
}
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

const KIND_SAYS: Record<DeskItem['kind'], string> = { captcha: 'Human check', code: 'Code', 'sign-in': 'Sign-in', other: 'Browser step' };

/** What the list page is told about each item: no tab ids, no addresses beyond the host. */
export function deskListing(items: readonly DeskItem[], now: number): Array<{ id: string; label: string; kind: string; note?: string; host?: string; minutes: number }> {
  return items.filter(item => item.status === 'waiting').map(item => ({
    id: item.id, label: item.label, kind: KIND_SAYS[item.kind], ...(item.note ? { note: item.note } : {}), ...(item.host ? { host: item.host } : {}),
    minutes: Math.max(0, Math.round((now - item.createdAt) / 60_000)),
  }));
}

/** What the list page is told about every agent tab: its id (the desk's links name it), title and address without query; the waiting item, if any. */
export function deskTabs(tabs: readonly TabView[], items: readonly DeskItem[]): Array<{ id: string; title: string; url: string; name?: string; waiting?: string }> {
  const waiting = new Map(items.filter(item => item.status === 'waiting').map(item => [item.targetId, item.id]));
  return tabs.filter(tab => !tab.anchor).map(tab => {
    const url = listedUrl(tab.url ?? '');
    const item = waiting.get(tab.id);
    return { id: tab.id, title: (tab.title || url || 'New tab').slice(0, 120), url: url.slice(0, 200), ...(tab.tab ? { name: tab.tab.slice(0, 60) } : {}), ...(item ? { waiting: item } : {}) };
  }).sort((a, b) => Number(Boolean(b.waiting)) - Number(Boolean(a.waiting)));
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
<main><h1>Waiting on you</h1><div id="sub">Checking…</div><div id="notices"></div><div id="list"></div><div id="empty" hidden>Nothing is waiting. This page updates by itself.</div><h1>Agent browsers</h1><div id="tabsub" class="meta">Tap a tab to watch it live; you can click and type in it too.</div><div id="tabs"></div></main>
<script>
(() => {
const base = location.pathname.replace(/\\/$/, '');
const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text !== undefined) n.textContent = text; return n; };
let last = '';
const draw = (items) => {
  const key = JSON.stringify(items);
  document.title = items.length ? '(' + items.length + ') ClikCode desk' : 'ClikCode desk';
  document.getElementById('sub').textContent = items.length ? items.length + (items.length === 1 ? ' tab is' : ' tabs are') + ' waiting. Tap one, finish it, tap Done.' : 'All clear.';
  document.getElementById('empty').hidden = items.length > 0;
  if (key === last) return;
  last = key;
  const list = document.getElementById('list');
  list.textContent = '';
  for (const item of items) {
    const a = el('a', 'item'); a.href = base + '/t/' + encodeURIComponent(item.id) + '/';
    const top = el('div', 'top'); top.append(el('span', 'label', item.label), el('span', 'kind', item.kind)); a.append(top);
    if (item.note) a.append(el('div', 'note', item.note));
    a.append(el('div', 'meta', (item.host ? item.host + ' · ' : '') + (item.minutes < 1 ? 'just now' : item.minutes + ' min')));
    list.append(a);
  }
};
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
    const a = el('a', 'item'); a.href = base + (tab.waiting ? '/t/' + encodeURIComponent(tab.waiting) : '/b/' + encodeURIComponent(tab.id)) + '/';
    const top = el('div', 'top'); top.append(el('span', 'label', tab.title), el('span', tab.waiting ? 'kind' : 'kind watch', tab.waiting ? 'Waiting' : 'Watch')); a.append(top);
    a.append(el('div', 'meta', (tab.name ? tab.name + ' · ' : '') + tab.url));
    box.append(a);
  }
};
const load = async () => {
  try {
    const [r, n, t] = await Promise.all([fetch(base + '/items', { cache: 'no-store' }), fetch(base + '/notices', { cache: 'no-store' }), fetch(base + '/tabs', { cache: 'no-store' })]);
    if (n.ok) drawNotices(await n.json());
    if (r.ok) draw(await r.json());
    if (t.ok) drawTabs(await t.json());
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
}

/** Serve the desk until `stop()`. Resolves once it listens; undefined when no port could be taken. */
export async function startHandoffDesk(deps: DeskDeps): Promise<{ readonly address: string; stop(): Promise<void> } | undefined> {
  const { stateDir, context } = deps;
  const livePages = async () => pagesById([context, ...await deps.contexts?.() ?? []]);
  const now = deps.now ?? Date.now;
  // The token is replaced once it is too old (DESK_TOKEN_MAX_AGE_MS) and no link is waiting on it; the old link then answers 410 "replaced".
  const someoneWaits = async (): Promise<boolean> => (await listDeskItems(stateDir)).some(item => item.status === 'waiting');
  let token = await deskToken(stateDir, { now: now(), keep: await someoneWaits() });
  const views = new Map<string, { socket: LiteSocket; view: LiveView }>();
  const host = deps.hosts[0]!;
  const listTabs = deps.tabs ?? (() => allTabs(stateDir, { now: now() }));

  const route = (request: IncomingMessage): { ok: boolean; rest: string } => {
    const [, first, rest] = /^\/([^/?]+)(\/[^?]*)?/.exec(request.url ?? '/') ?? [];
    return { ok: Boolean(first) && sameToken(first!, token), rest: rest ?? '/' };
  };
  const waiting = async (id: string): Promise<DeskItem | undefined> => (await listDeskItems(stateDir)).find(item => item.id === id);
  const lane = browserLane();
  /** A link made by another lane's host (the connector loop's, say) reaches this one when the address is shared: it is sent on to the
   * host that holds it, never answered as if it were no link at all. Matched by the token alone; nothing of the other desk is told. */
  const siblingOf = async (request: IncomingMessage): Promise<string | undefined> => {
    const first = /^\/([^/?]+)/.exec(request.url ?? '/')?.[1];
    if (!first) return undefined;
    for (const other of await allLanes(stateDir)) {
      if (other === lane) continue;
      const info = await readDeskInfo(stateDir, undefined, other);
      if (!info || !sameToken(first, info.token)) continue;
      return `${info.public ?? `http://${info.host}:${info.port}`}${request.url}`;
    }
    return undefined;
  };

  const onRequest = (request: IncomingMessage, response: ServerResponse): void => {
    void (async () => {
      const { ok, rest } = route(request);
      if (!ok && request.method === 'GET') {
        const sibling = await siblingOf(request);
        if (sibling) { response.writeHead(307, { location: sibling, 'cache-control': 'no-store' }).end(); lifecycle('handoff.desk.sent-to-lane', { from: lane }); return; }
      }
      if (!ok && request.method === 'GET') {
        const first = /^\/([^/?]+)/.exec(request.url ?? '/')?.[1];
        if (first && (await retiredDeskTokens(stateDir)).some(old => sameToken(first, old))) {
          lifecycle('handoff.desk.old-link', { lane });
          response.writeHead(410, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' }).end('This link was replaced by a newer one. Ask the agent that sent it for a new link.');
          return;
        }
      }
      if (!ok || request.method !== 'GET') { response.writeHead(404).end(); return; }
      response.setHeader('cache-control', 'no-store');
      const asked = request.headers.host ?? '';
      const socketOrigin = /^[\w.:[\]-]{1,80}$/.test(asked) ? ` ws://${asked}` : '';
      const csp = `default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src blob: data:; connect-src 'self'${socketOrigin}`;
      if (rest === '/') { response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': csp }).end(deskListPage()); return; }
      if (rest === '/notices') { response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(deskNotices(await listNotices(stateDir), now()))); return; }
      if (rest === '/tabs') { response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(deskTabs(await listTabs() ?? [], await listDeskItems(stateDir)))); return; }
      const watched = /^\/b\/([A-Fa-f0-9]{8,64})(\/ping|\/)?$/.exec(rest);
      if (watched) {
        const known = (await listTabs() ?? []).some(tab => tab.id === watched[1] && !tab.anchor);
        if (!known) { response.writeHead(410, { 'content-type': 'text/plain; charset=utf-8' }).end('This tab is closed.'); return; }
        if (watched[2] === '/ping') { response.writeHead(204).end(); return; }
        if (watched[2] === undefined) { response.writeHead(302, { location: `/${token}/b/${watched[1]}/` }).end(); return; }
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': csp }).end(handoffPage({ back: `/${token}/`, watch: true }));
        return;
      }
      if (rest === '/items') { response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(deskListing(await listDeskItems(stateDir), now()))); return; }
      const tab = /^\/t\/([A-Za-z0-9_-]{6,40})(\/ping|\/)?$/.exec(rest);
      if (tab) {
        const item = await waiting(tab[1]!);
        // A finished or unknown item answers 410, which the live page reads as "this link has ended".
        if (!item || item.status !== 'waiting') { response.writeHead(410, { 'content-type': 'text/plain; charset=utf-8' }).end('This step is finished.'); return; }
        if (tab[2] === '/ping') { response.writeHead(204).end(); return; }
        if (tab[2] === undefined) { response.writeHead(302, { location: `/${token}/t/${item.id}/` }).end(); return; }
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': csp }).end(handoffPage({ back: `/${token}/` }));
        return;
      }
      response.writeHead(404).end();
    })().catch(error => { quiet('agent/computer/handoff-desk')(error); if (!response.headersSent) response.writeHead(500); response.end(); });
  };

  /** One viewer per tab: a reload or a second device takes over from the one before. */
  const takeOver = async (key: string): Promise<void> => {
    const before = views.get(key);
    views.delete(key);
    if (before) lifecycle('handoff.desk.viewer-replaced', { lane, key: key.startsWith('b:') ? 'tab' : 'item' });
    before?.socket.close(VIEWER_TAKEN_OVER);
    await before?.view.stop();
  };

  const onUpgrade = (request: IncomingMessage, socket: Duplex, head: Buffer): void => {
    const { ok, rest } = route(request);
    const watched = /^\/b\/([A-Fa-f0-9]{8,64})\/live$/.exec(rest);
    if (ok && watched) {
      const targetId = watched[1]!;
      void (async () => {
        const page = (await livePages()).get(targetId);
        if (!page) { socket.end('HTTP/1.1 410 Gone\r\nConnection: close\r\n\r\n'); return; }
        const accepted = acceptWebSocket(request, socket, head, { allowOrigin: origin => sameOrigin(origin, request.headers.host) });
        if (!accepted) return;
        const key = `b:${targetId}`;
        await takeOver(key);
        const view = new LiveView(page, accepted, () => undefined, () => undefined, { watch: true });
        views.set(key, { socket: accepted, view });
        accepted.onClose(() => { if (views.get(key)?.socket === accepted) views.delete(key); });
        // A closed tab leaves a still picture: the viewer's page reads the close and goes back to the list.
        page.once('close', () => accepted.close(1001));
        await view.start();
      })().catch(error => { quiet('agent/computer/handoff-desk')(error); socket.destroy(); });
      return;
    }
    const tab = /^\/t\/([A-Za-z0-9_-]{6,40})\/live$/.exec(rest);
    if (!ok || !tab) { socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n'); return; }
    const id = tab[1]!;
    void (async () => {
      const item = await waiting(id);
      if (!item || item.status !== 'waiting') { socket.end('HTTP/1.1 410 Gone\r\nConnection: close\r\n\r\n'); return; }
      const page = (await livePages()).get(item.targetId);
      if (!page) { await finishDeskItem(stateDir, id, 'closed', now()); socket.end('HTTP/1.1 410 Gone\r\nConnection: close\r\n\r\n'); return; }
      const accepted = acceptWebSocket(request, socket, head, { allowOrigin: origin => sameOrigin(origin, request.headers.host) });
      if (!accepted) return;
      await takeOver(id);
      const view = new LiveView(page, accepted, () => {
        void finishDeskItem(stateDir, id, 'done', now()).then(() => lifecycle('handoff.desk.done', { id, label: item.label, kind: item.kind, waitedMs: now() - item.createdAt })).catch(quiet('agent/computer/handoff-desk'));
        if (!accepted.closed) accepted.send(JSON.stringify({ t: 'done' }));
        const mine = views.get(id);
        views.delete(id);
        setTimeout(() => { accepted.close(1000); void mine?.view.stop(); }, 80);
      });
      views.set(id, { socket: accepted, view });
      accepted.onClose(() => { if (views.get(id)?.socket === accepted) views.delete(id); });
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
  const published = outcome && 'published' in outcome ? outcome.published : undefined;
  const publicWhy = outcome && 'why' in outcome ? outcome.why : undefined;
  if (publicWhy) lifecycle('handoff.desk.not-public', { lane, why: publicWhy });
  const info = (): DeskInfo => ({ pid: process.pid, host, port, token, hosts: [...deps.hosts], lane, ...(published ? { public: published.base } : {}), ...(publicWhy ? { publicWhy } : {}) });
  await writeDeskInfo(stateDir, info());
  const rotate = async (): Promise<void> => {
    // An old address is replaced only when nobody is waiting on a link under it: replacing it mid-wait ends that person's link.
    const fresh = await deskToken(stateDir, { now: now(), keep: await someoneWaits() });
    if (fresh === token) return;
    token = fresh;
    // The open live views were reached through the old address; they end with it.
    for (const { socket, view } of views.values()) { socket.close(1001); await view.stop().catch(quiet('agent/computer/handoff-desk')); }
    views.clear();
    await writeDeskInfo(stateDir, info());
    lifecycle('handoff.desk.token-rotated', { hosts: deps.hosts, port });
  };
  const tidy = async (): Promise<void> => { await rotate(); await tidyDesk(stateDir, new Set((await livePages()).keys()), now()); };
  const timer = setInterval(() => { void tidy().catch(quiet('agent/computer/handoff-desk')); }, TIDY_EVERY_MS);
  timer.unref();
  lifecycle('handoff.desk.up', { hosts: deps.hosts, port, lane, public: Boolean(published) });
  return {
    get address() { return `${published?.base ?? `http://${host}:${port}`}/${token}/`; },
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
