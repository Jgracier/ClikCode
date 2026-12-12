import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { deskBase, deskLocalBase, deskSharedBase, readDeskInfo, ticketLink, writeDeskInfo } from './handoff-desk-store.js';
import { bindingSetCookie, deskListPage, deskNotices, deskTabs, startHandoffDesk, viewerOf } from './handoff-desk.js';
import { mintTicket, revokeTicketsFor } from './view-tickets.js';
import { askForHelp } from './tab-control.js';
import { planTabClosures, type TabRecord } from './tab-registry.js';

let dir = '';
beforeEach(() => { dir = mkdtempSync(path.join(tmpdir(), 'desk-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

it('says where the desk is only while its host process is alive', async () => {
  await writeDeskInfo(dir, { pid: 4242, host: '100.70.1.2', port: 47811 });
  expect(await readDeskInfo(dir, () => true)).toMatchObject({ port: 47811 });
  expect(await readDeskInfo(dir, () => false)).toBeUndefined();
});

it('never closes a desk-held tab: not for a dead owner, idleness or the tab cap', () => {
  const record = (id: string, lastUsedAt: number, ownerPid: number): TabRecord => ({ id, ownerPid, owner: 'w', openedAt: 0, lastUsedAt });
  const now = 10 * 3_600_000;
  const records = [record('held', 0, 99), record('dead', now, 99), record('idle', 0, 1), record('a', now - 60_000, 1), record('b', now - 50_000, 1)];
  const plan = planTabClosures({ records, liveIds: new Set(records.map(r => r.id)), now, limits: { idleMs: 20 * 60_000, maxTabs: 1 }, alive: pid => pid === 1, deskHeld: new Set(['held']) });
  const closed = plan.close.map(c => c.id);
  expect(closed).not.toContain('held');
  expect(closed).toEqual(expect.arrayContaining(['dead', 'idle']));
});

it('the desk page lists notices from background programs: title, message, address and age only', () => {
  const notices = deskNotices([{ key: 'k', title: 'Writes held', message: 'Renew the unlock.', url: 'https://example.com/u', createdAt: 0, updatedAt: 0, count: 2, desktopAt: 0 }], 180_000);
  expect(notices).toEqual([{ title: 'Writes held', message: 'Renew the unlock.', url: 'https://example.com/u', minutes: 3 }]);
  expect(deskListPage()).toContain("fetch(base + '/notices'");
});

it('shares the loopback address in ClikDeploy\'s remote terminal (the app forwards it through the agent) and the tailnet one elsewhere; a link is base + ticket', () => {
  const info = { pid: 1, host: '100.70.212.126', port: 47811, hosts: ['100.70.212.126', '127.0.0.1'] };
  expect(deskSharedBase(info, { CLIKDEPLOY_REMOTE_TERMINAL: '1' })).toBe('http://127.0.0.1:47811');
  expect(deskSharedBase(info, {})).toBe('http://100.70.212.126:47811');
  expect(deskBase({ ...info, public: 'https://x.ts.net' })).toBe('https://x.ts.net');
  expect(deskLocalBase(info)).toBe('http://127.0.0.1:47811');
  expect(ticketLink('https://x.ts.net', 'abc')).toBe('https://x.ts.net/abc/');
});

it('lists tabs with the asking ones first, the anchor never, and no query strings', async () => {
  const tab = (id: string, extra: Record<string, unknown> = {}) => ({ id, ownerPid: 1, owner: 'w', openedAt: 0, lastUsedAt: 0, url: `https://x.test/${id}?code=secret`, title: `T ${id}`, recorded: true, ...extra });
  const tabs = [tab('AAAA0001'), tab('BBBB0002'), tab('CCCC0003', { anchor: true, url: 'about:blank' })];
  await askForHelp(dir, { targetId: 'BBBB0002', label: 'acme', kind: 'captcha' });
  const { listTabStates } = await import('./tab-control.js');
  const listed = deskTabs(tabs, await listTabStates(dir));
  expect(listed.map(t => t.id)).toEqual(['BBBB0002', 'AAAA0001']);
  expect(JSON.stringify(listed)).not.toContain('secret');
});

/** Binds a ticket as the page's own script does (a same-origin POST) and returns the cookie this browser then sends. */
async function bindAs(base: string, ticket: string): Promise<string> {
  const bound = await fetch(`${base}/${ticket}/bind`, { method: 'POST', headers: { origin: base } });
  expect(bound.status).toBe(204);
  const set = bound.headers.get('set-cookie') ?? '';
  expect(set).toMatch(/HttpOnly/);
  expect(set).toMatch(/SameSite=Strict/);
  expect(set).not.toContain(ticket);
  return set.split(';')[0]!;
}

it('serves by ticket only: a tab ticket sees its tab, an all ticket sees the list, anything else is refused; a revoked ticket stops', async () => {
  const tab = (id: string, extra: Record<string, unknown> = {}) => ({ id, ownerPid: 1, owner: 'w', openedAt: 0, lastUsedAt: 0, url: `https://x.test/${id}?code=secret`, title: `T ${id}`, recorded: true, ...extra });
  const tabs = [tab('AAAA0001'), tab('BBBB0002'), tab('CCCC0003', { anchor: true, url: 'about:blank' })];
  const context = { pages: () => [] } as unknown as Parameters<typeof startHandoffDesk>[0]['context'];
  const desk = await startHandoffDesk({ stateDir: dir, hosts: ['127.0.0.1'], context, port: 0, tabs: async () => tabs });
  try {
    const info = (await readDeskInfo(dir))!;
    const base = deskLocalBase(info);
    expect(desk!.base).toBe(base);
    const one = await mintTicket(dir, { kind: 'tab', targetId: 'AAAA0001' }, 'test');
    const all = await mintTicket(dir, { kind: 'all' }, 'test');
    const oneCookie = await bindAs(base, one.ticket);
    const allCookie = await bindAs(base, all.ticket);
    expect((await fetch(`${base}/${one.ticket}/`, { headers: { cookie: oneCookie } })).status).toBe(200);
    expect((await fetch(`${base}/${one.ticket}/tabs`, { headers: { cookie: oneCookie } })).status).toBe(404);
    expect((await fetch(`${base}/${one.ticket}/b/BBBB0002/`, { headers: { cookie: oneCookie } })).status).toBe(404);
    const listed = await (await fetch(`${base}/${all.ticket}/tabs`, { headers: { cookie: allCookie } })).json() as Array<{ id: string }>;
    expect(listed.map(t => t.id)).toEqual(['AAAA0001', 'BBBB0002']);
    expect((await fetch(`${base}/${all.ticket}/b/BBBB0002/`, { headers: { cookie: allCookie } })).status).toBe(200);
    expect((await fetch(`${base}/${all.ticket}/b/CCCC0003/`, { headers: { cookie: allCookie } })).status).toBe(410);
    expect((await fetch(`${base}/`)).status).toBe(404);
    const nothing = await fetch(`${base}/${'x'.repeat(32)}/`);
    expect(nothing.status).toBe(404);
    expect(await nothing.text()).toContain('not valid any more');
    await revokeTicketsFor(dir, 'AAAA0001');
    expect((await fetch(`${base}/${one.ticket}/`, { headers: { cookie: oneCookie } })).status).toBeGreaterThanOrEqual(404);
  } finally { await desk?.stop(); }
});

it('logs where a viewer came from by the socket, trusting only the forwarded hop our own loopback proxy added', () => {
  const at = (remoteAddress: string, xff?: string) => viewerOf({ headers: xff ? { 'x-forwarded-for': xff } : {}, socket: { remoteAddress } }).from;
  expect(at('100.64.0.9', '203.0.113.7')).toBe('100.64.0.9'); // a tailnet peer cannot name another address
  expect(at('127.0.0.1', '203.0.113.7, 198.51.100.4')).toBe('198.51.100.4'); // Funnel's hop, not the client's own claim
  expect(at('::ffff:127.0.0.1', '198.51.100.4')).toBe('198.51.100.4');
  expect(at('127.0.0.1')).toBe('127.0.0.1');
});

it('binds a link to the first browser that opens it: a second browser is refused on every path and logged, the first one keeps it', async () => {
  const tabs = [{ id: 'AAAA0001', ownerPid: 1, owner: 'w', openedAt: 0, lastUsedAt: 0, url: 'https://x.test/a', title: 'A', recorded: true }];
  const context = { pages: () => [] } as unknown as Parameters<typeof startHandoffDesk>[0]['context'];
  const desk = await startHandoffDesk({ stateDir: dir, hosts: ['127.0.0.1'], context, port: 0, tabs: async () => tabs });
  try {
    const base = deskLocalBase((await readDeskInfo(dir))!);
    const all = await mintTicket(dir, { kind: 'all' }, 'test');
    // Unbound: the page only (a link preview that GETs it binds nothing); no data, and a bind needs the page's own origin.
    expect((await fetch(`${base}/${all.ticket}/`)).status).toBe(200);
    expect((await fetch(`${base}/${all.ticket}/tabs`)).status).toBe(403);
    expect((await fetch(`${base}/${all.ticket}/bind`, { method: 'POST' })).status).toBe(403);
    expect((await fetch(`${base}/${all.ticket}/bind`, { method: 'POST', headers: { origin: 'https://evil.test' } })).status).toBe(403);
    const first = await bindAs(base, all.ticket);
    expect((await fetch(`${base}/${all.ticket}/tabs`, { headers: { cookie: first } })).status).toBe(200);
    expect((await fetch(`${base}/${all.ticket}/bind`, { method: 'POST', headers: { origin: base, cookie: first } })).status).toBe(204);
    // A second browser: no cookie, or a made-up one.
    const second = await fetch(`${base}/${all.ticket}/bind`, { method: 'POST', headers: { origin: base } });
    expect(second.status).toBe(403);
    expect(await second.text()).toContain('already open in another browser');
    expect((await fetch(`${base}/${all.ticket}/`)).status).toBe(403);
    expect((await fetch(`${base}/${all.ticket}/tabs`, { headers: { cookie: `${first.split('=')[0]}=${'A'.repeat(43)}` } })).status).toBe(403);
    expect((await fetch(`${base}/${all.ticket}/tabs`, { headers: { cookie: first } })).status).toBe(200);
  } finally { await desk?.stop(); }
});

it('sets the binding cookie Secure only when our own loopback proxy says the request came over HTTPS', () => {
  expect(bindingSetCookie({ headers: { 'x-forwarded-proto': 'https' }, socket: { remoteAddress: '127.0.0.1' } }, 'abc', 's')).toMatch(/; Secure$/);
  expect(bindingSetCookie({ headers: { 'x-forwarded-proto': 'https' }, socket: { remoteAddress: '100.64.0.9' } }, 'abc', 's')).not.toContain('Secure');
  expect(bindingSetCookie({ headers: {}, socket: { remoteAddress: '127.0.0.1' } }, 'abc', 's')).toBe('cv_abc=s; Path=/; Max-Age=43200; HttpOnly; SameSite=Strict');
});
