import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { funnelAvailability, funnelPortFor } from './funnel.js';
import { withLane } from './browser-lane.js';
import { deskAddress, deskItemAddress, deskReach, deskSharedAddress, deskToken, writeDeskInfo, type DeskInfo } from './handoff-desk-store.js';
import { startHandoffDesk } from './handoff-desk.js';

const READY = { BackendState: 'Running', CertDomains: ['linux.tail1.ts.net'], Self: { DNSName: 'linux.tail1.ts.net.', CapMap: { funnel: null, 'https://tailscale.com/cap/ssh': null } } };

it('publishes only when HTTPS certificates and the funnel attribute are both there, and says which is missing', () => {
  expect(funnelAvailability(READY)).toEqual({ ok: true, name: 'linux.tail1.ts.net' });
  expect(funnelAvailability({ ...READY, CertDomains: null })).toMatchObject({ ok: false, why: expect.stringContaining('HTTPS certificates') });
  expect(funnelAvailability({ ...READY, Self: { DNSName: 'linux.tail1.ts.net.', CapMap: {} } })).toMatchObject({ ok: false, why: expect.stringContaining('funnel') });
  expect(funnelAvailability({ ...READY, BackendState: 'NeedsLogin' })).toMatchObject({ ok: false, why: expect.stringContaining('needslogin') });
  expect(funnelAvailability(undefined)).toMatchObject({ ok: false });
});

it('gives each of the first three lanes its own Funnel port and the rest none', () => {
  expect([0, 1, 2, 3].map(funnelPortFor)).toEqual([443, 8443, 10000, undefined]);
});

const base: DeskInfo = { pid: 1, host: '100.70.1.2', port: 47812, token: 't'.repeat(32), hosts: ['100.70.1.2', '127.0.0.1'] };

it('a published desk is addressed on its public HTTPS name; one that is not says it opens only on the tailnet, and why', () => {
  const published = { ...base, public: 'https://linux.tail1.ts.net' };
  expect(deskAddress(published)).toBe(`https://linux.tail1.ts.net/${base.token}/`);
  expect(deskItemAddress(published, 'abc')).toBe(`https://linux.tail1.ts.net/${base.token}/t/abc/`);
  expect(deskSharedAddress(published, { CLIKDEPLOY_REMOTE_TERMINAL: '1' })).toBe(deskAddress(published));
  expect(deskReach(published)).toContain('any device');
  const closed = { ...base, publicWhy: 'Funnel is not allowed for this computer' };
  expect(deskAddress(closed)).toBe(`http://100.70.1.2:47812/${base.token}/`);
  expect(deskReach(closed)).toContain('only on devices on your Tailscale network');
  expect(deskReach(closed)).toContain('Funnel is not allowed');
});

let dir = '';
beforeEach(() => { dir = mkdtempSync(path.join(tmpdir(), 'funnel-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

it('a link made by another lane\'s host is sent on to it, not refused; an unknown token is still a 404', async () => {
  const loopToken = await withLane('loop', () => deskToken(dir));
  await withLane('loop', () => writeDeskInfo(dir, { pid: process.pid, host: '127.0.0.1', port: 47811, token: loopToken, public: 'https://linux.tail1.ts.net:8443', lane: 'loop' }));
  const stopped: string[] = [];
  const desk = await startHandoffDesk({
    stateDir: dir, hosts: ['127.0.0.1'], port: 0, context: { pages: () => [] } as never,
    publish: async () => ({ published: { base: 'https://linux.tail1.ts.net', stop: async () => { stopped.push('main'); } } }),
  });
  expect(desk).toBeDefined();
  expect(desk!.address.startsWith('https://linux.tail1.ts.net/')).toBe(true);
  const local = `http://127.0.0.1:${(JSON.parse(await (await import('node:fs/promises')).readFile(path.join(dir, 'computer', 'desk', 'desk.json'), 'utf8')) as DeskInfo).port}`;
  const sent = await fetch(`${local}/${loopToken}/t/abc/`, { redirect: 'manual' });
  expect(sent.status).toBe(307);
  expect(sent.headers.get('location')).toBe(`https://linux.tail1.ts.net:8443/${loopToken}/t/abc/`);
  expect((await fetch(`${local}/${'x'.repeat(32)}/`, { redirect: 'manual' })).status).toBe(404);
  const saved = JSON.parse(await (await import('node:fs/promises')).readFile(path.join(dir, 'computer', 'desk', 'desk.json'), 'utf8')) as DeskInfo;
  expect(saved).toMatchObject({ lane: 'main', public: 'https://linux.tail1.ts.net' });
  await desk!.stop();
  expect(stopped).toEqual(['main']);
});

it('a desk that could not be published records why, and is addressed on the tailnet', async () => {
  const desk = await startHandoffDesk({ stateDir: dir, hosts: ['127.0.0.1'], port: 0, context: { pages: () => [] } as never, publish: async () => ({ why: 'HTTPS certificates are not switched on for this tailnet' }) });
  const saved = JSON.parse(await (await import('node:fs/promises')).readFile(path.join(dir, 'computer', 'desk', 'desk.json'), 'utf8')) as DeskInfo;
  expect(saved.public).toBeUndefined();
  expect(saved.publicWhy).toContain('HTTPS certificates');
  expect(desk!.address.startsWith('http://')).toBe(true);
  await desk!.stop();
});

it('a viewer that another window took over stops reconnecting and says so; a tap it cannot send is said, not dropped', async () => {
  const { handoffPage, VIEWER_TAKEN_OVER } = await import('./handoff-page.js');
  const page = handoffPage();
  expect(VIEWER_TAKEN_OVER).toBe(4001);
  expect(page).toContain(`closed.code === ${VIEWER_TAKEN_OVER}`);
  expect(page).toContain('open in another window or device');
  expect(page).toContain('did not reach the page');
});
