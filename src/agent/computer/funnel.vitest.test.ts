import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { funnelAvailability, funnelPortFor } from './funnel.js';
import { withLane } from './browser-lane.js';
import { deskBase, deskReach, deskSharedBase, writeDeskInfo, type DeskInfo } from './handoff-desk-store.js';
import { startHandoffDesk } from './handoff-desk.js';
import { mintTicket } from './view-tickets.js';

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

const base: DeskInfo = { pid: 1, host: '100.70.1.2', port: 47812, hosts: ['100.70.1.2', '127.0.0.1'] };

it('a published desk is addressed on its public HTTPS name; one that is not says it opens only on the tailnet, and why', () => {
  const published = { ...base, public: 'https://linux.tail1.ts.net' };
  expect(deskBase(published)).toBe('https://linux.tail1.ts.net');
  expect(deskSharedBase(published, { CLIKDEPLOY_REMOTE_TERMINAL: '1' })).toBe(deskBase(published));
  expect(deskReach(published, {})).toContain('any device');
  const closed = { ...base, publicWhy: 'Funnel is not allowed for this computer' };
  expect(deskBase(closed)).toBe('http://100.70.1.2:47812');
  expect(deskReach(closed, {})).toContain('only on devices on your Tailscale network');
  expect(deskReach(closed, {})).toContain('Funnel is not allowed');
  // A link on loopback opens only here, said so; in ClikDeploy's remote terminal the app carries loopback.
  const loopback = { pid: 1, host: '127.0.0.1', port: 47812, hosts: ['127.0.0.1'] };
  expect(deskReach(loopback, {})).toBe('only on this computer: it has no Tailscale address');
  expect(deskReach(loopback, {})).not.toContain('Tailscale network');
  expect(deskReach(loopback, { CLIKDEPLOY_REMOTE_TERMINAL: '1' })).toContain('ClikDeploy app');
});

let dir = '';
beforeEach(() => { dir = mkdtempSync(path.join(tmpdir(), 'funnel-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

it('a ticket made by another lane\'s host is sent on to it, not refused; an unknown ticket is still a 404', async () => {
  const loopToken = (await withLane('loop', () => mintTicket(dir, { kind: 'tab', targetId: 'ABCD1234' }, 'test', Date.now(), 'loop'))).ticket;
  await withLane('loop', () => writeDeskInfo(dir, { pid: process.pid, host: '127.0.0.1', port: 47811, public: 'https://linux.tail1.ts.net:8443', lane: 'loop' }));
  const stopped: string[] = [];
  const desk = await startHandoffDesk({
    stateDir: dir, hosts: ['127.0.0.1'], port: 0, context: { pages: () => [] } as never,
    publish: async () => ({ published: { base: 'https://linux.tail1.ts.net', stop: async () => { stopped.push('main'); } } }),
  });
  expect(desk).toBeDefined();
  expect(desk!.base).toBe('https://linux.tail1.ts.net');
  const local = `http://127.0.0.1:${(JSON.parse(await (await import('node:fs/promises')).readFile(path.join(dir, 'computer', 'desk', 'desk.json'), 'utf8')) as DeskInfo).port}`;
  const sent = await fetch(`${local}/${loopToken}/`, { redirect: 'manual' });
  expect(sent.status).toBe(307);
  expect(sent.headers.get('location')).toBe(`https://linux.tail1.ts.net:8443/${loopToken}/`);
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
  expect(desk!.base.startsWith('http://')).toBe(true);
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

it('a published desk the person turns off is withdrawn at the next tidy, and says why', async () => {
  const { vi } = await import('vitest');
  vi.useFakeTimers({ toFake: ['setInterval'] });
  try {
    let wanted = true;
    const stopped: string[] = [];
    const desk = await startHandoffDesk({
      stateDir: dir, hosts: ['127.0.0.1'], port: 0, context: { pages: () => [] } as never,
      publish: async () => ({ published: { base: 'https://linux.tail1.ts.net', stop: async () => { stopped.push('main'); } } }),
      stillPublic: async () => wanted,
    });
    const read = async () => JSON.parse(await (await import('node:fs/promises')).readFile(path.join(dir, 'computer', 'desk', 'desk.json'), 'utf8')) as DeskInfo;
    vi.advanceTimersByTime(30_000);
    await new Promise(resolve => setTimeout(resolve, 50));
    expect((await read()).public).toBe('https://linux.tail1.ts.net');
    wanted = false;
    vi.advanceTimersByTime(30_000);
    for (let i = 0; i < 50 && !stopped.length; i++) await new Promise(resolve => setTimeout(resolve, 10));
    expect(stopped).toEqual(['main']);
    expect(await read()).toMatchObject({ publicWhy: 'public links were turned off' });
    expect((await read()).public).toBeUndefined();
    await desk!.stop();
    expect(stopped).toEqual(['main']);
  } finally { vi.useRealTimers(); }
});

it('Funnel runs in the foreground for as long as the desk is published, and ends a background one left on the desk\'s port first', async () => {
  const { chmodSync, writeFileSync, readFileSync } = await import('node:fs');
  const { publishDesk } = await import('./funnel.js');
  const bin = path.join(dir, 'bin');
  const log = path.join(dir, 'calls.log');
  (await import('node:fs')).mkdirSync(bin);
  writeFileSync(path.join(bin, 'tailscale'), `#!/bin/sh
echo "$*" >> '${log}'
case "$*" in
  "status --json") echo '${JSON.stringify(READY)}' ;;
  "funnel status --json") echo '{"Web":{"linux.tail1.ts.net:443":{"Handlers":{"/":{"Proxy":"http://127.0.0.1:47811"}}}},"AllowFunnel":{"linux.tail1.ts.net:443":true}}' ;;
  *" off") exit 0 ;;
  "funnel --https=443 http://127.0.0.1:47811") echo "Available on the internet:"; echo "https://linux.tail1.ts.net/"; echo "Press Ctrl+C to exit."; trap 'echo stopped >> "${log}"; exit 0' TERM; while :; do sleep 0.05; done ;;
  *) echo "refused: no such port" >&2; exit 1 ;;
esac
`);
  chmodSync(path.join(bin, 'tailscale'), 0o755);
  const before = process.env.PATH;
  process.env.PATH = `${bin}:${before}`;
  try {
    const outcome = await publishDesk(47811, 443);
    expect(outcome).toHaveProperty('published');
    const published = (outcome as { published: { base: string; stop(): Promise<void> } }).published;
    expect(published.base).toBe('https://linux.tail1.ts.net');
    let calls = readFileSync(log, 'utf8').trim().split('\n');
    expect(calls).toContain('funnel --https=443 off');
    expect(calls.some(call => call.includes('--bg'))).toBe(false);
    await published.stop();
    calls = readFileSync(log, 'utf8').trim().split('\n');
    expect(calls.at(-1)).toBe('stopped');
    // Tailscale's own refusal is the reason, and nothing is left running.
    expect(await publishDesk(47999, 8443)).toMatchObject({ why: expect.stringContaining('refused: no such port') });
  } finally { process.env.PATH = before; }
});
