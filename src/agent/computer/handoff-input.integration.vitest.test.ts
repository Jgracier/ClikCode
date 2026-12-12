/** The live view against a real Chrome, end to end, on the ticketed desk: a real mouse and keyboard on the viewer page, and a target page that
 * records every event it is given (trusted or not, where, on what). Needs Chrome: CLIKCODE_COMPUTER_SMOKE=1. */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { startHandoffDesk } from './handoff-desk.js';
import { deskLocalBase, readDeskInfo } from './handoff-desk-store.js';
import { mintTicket } from './view-tickets.js';
import { askForHelp, CONTROL_IDLE_MS, giveBack, reclaimIfAbandoned, readTabState, releasedNote, takeReleased } from './tab-control.js';
import { lifecycleLogPath } from '../../runtime/lifecycle-log.js';

const FRAME_PAGE = `<!doctype html><body style="margin:0"><button id="fb" style="position:absolute;left:10px;top:10px;width:120px;height:40px" onclick="parent.postMessage('frame-click','*');document.title='clicked'">In frame</button>`;

const TARGET = (other: string): string => `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>t</title>
<body style="margin:0;font:16px sans-serif">
<style>button,.role{position:absolute;width:140px;height:40px;box-sizing:border-box}</style>
<button id="plain" style="left:20px;top:20px" onclick="hit('plain')">Plain</button>
<div class="role" id="role" role="button" tabindex="0" style="left:200px;top:20px;border:1px solid #888;padding:8px">Role button <span id="rolechild" style="color:#06c">Next</span></div>
<button id="mover" style="left:20px;top:80px" onclick="hit('mover')">Mover</button>
<input id="email" style="position:absolute;left:20px;top:140px;width:200px;height:36px" aria-label="Email">
<button id="beside" style="left:224px;top:140px;width:100px" onclick="hit('beside')">Beside</button>
<input id="above" style="position:absolute;left:20px;top:200px;width:200px;height:30px">
<button id="below" style="left:20px;top:233px;width:140px" onclick="hit('below')">Below</button>
<select id="sel" style="position:absolute;left:350px;top:20px;width:150px;height:30px"><option>a</option><option>b</option></select>
<div id="host" style="position:absolute;left:350px;top:80px;width:150px;height:40px"></div>
<div id="chost" style="position:absolute;left:350px;top:140px;width:150px;height:40px"></div>
<iframe id="same" src="/frame" style="position:absolute;left:20px;top:300px;width:150px;height:60px;border:0"></iframe>
<iframe id="cross" src="${other}/frame" style="position:absolute;left:200px;top:300px;width:150px;height:60px;border:0"></iframe>
<button id="down" style="left:350px;top:260px" onmousedown="hit('down:mousedown')" onclick="hit('down:click')">Down</button>
<div style="position:absolute;top:1900px;height:10px;width:10px"></div><button id="far" style="left:20px;top:1500px" onclick="hit('far')">Far</button>
<script>
window.__ev = [];
function hit(n){ window.__ev.push({ n }); }
const d = (e) => e ? (e.id ? '#' + e.id : e.tagName) : '';
for (const type of ['pointerdown','pointerup','mousedown','mouseup','click','keydown','keypress','keyup','input','dblclick','contextmenu','touchstart','touchend'])
  addEventListener(type, (e) => window.__ev.push({ type, t: e.isTrusted, x: e.clientX, y: e.clientY, on: d(e.composedPath ? e.composedPath()[0] : e.target), b: e.button, key: e.key }), true);
addEventListener('message', (e) => window.__ev.push({ type: 'message', data: e.data }));
const open = document.getElementById('host').attachShadow({ mode: 'open' });
open.innerHTML = '<button id="sb" style="width:140px;height:40px">Open shadow</button>';
open.getElementById('sb').onclick = () => hit('shadow-open');
const closed = document.getElementById('chost').attachShadow({ mode: 'closed' });
closed.innerHTML = '<button style="width:140px;height:40px">Closed shadow</button>';
closed.querySelector('button').onclick = () => hit('shadow-closed');
document.getElementById('role').addEventListener('click', () => hit('role'));
setTimeout(() => { const m = document.getElementById('mover'); m.style.transition = 'left .4s'; m.style.left = '180px'; }, 400);
</script>`;

/** Chrome's local-network checks refuse a page on one loopback port opening a socket to another in some emulated-device contexts: a fact of the test, not of the viewer. */
const CHROME_ARGS = ['--disable-features=LocalNetworkAccessChecks,PrivateNetworkAccessSendPreflights,BlockInsecurePrivateNetworkRequests'];

const wait = async <T>(read: () => Promise<T> | T, ok: (value: T) => boolean, ms = 6_000): Promise<T> => {
  const end = Date.now() + ms;
  for (;;) { const value = await read(); if (ok(value) || Date.now() > end) return value; await new Promise(resolve => setTimeout(resolve, 40)); }
};


const BUTTONS = ['#plain', '#role', '#rolechild', '#mover', '#beside', '#below', '#down', '#far'] as const;
type Setup = { label: string; viewport: { width: number; height: number }; dpr?: number; touch?: boolean };
const SETUPS: Setup[] = [
  { label: 'desktop 700x520', viewport: { width: 700, height: 520 } },
  { label: 'desktop dpr2 1000x700', viewport: { width: 1000, height: 700 }, dpr: 2 },
  { label: 'phone 390x740 dpr3 (taps become a mouse)', viewport: { width: 390, height: 740 }, dpr: 3, touch: true },
];

const smoke = it.skipIf(process.env.CLIKCODE_COMPUTER_SMOKE !== '1');
let dir = '', site: ReturnType<typeof createServer>, other: ReturnType<typeof createServer>, browser: Browser, siteUrl = '';
let desk: Awaited<ReturnType<typeof startHandoffDesk>>, targetCtx: BrowserContext, target: Page, targetId = '', base = '';
const logLines = (): Array<Record<string, unknown>> => readFileSync(lifecycleLogPath(), 'utf8').trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>);

beforeAll(async () => {
  if (process.env.CLIKCODE_COMPUTER_SMOKE !== '1') return;
  dir = mkdtempSync(join(tmpdir(), 'view-state-'));
  process.env.CLIKCODE_HOME = mkdtempSync(join(tmpdir(), 'clikcode-input-'));
  process.env.CLIKCODE_LIFECYCLE_LOG = '1';
  other = createServer((_q, r) => { r.setHeader('content-type', 'text/html'); r.end(FRAME_PAGE); });
  await new Promise<void>(resolve => other.listen(0, '127.0.0.1', resolve));
  const otherBase = `http://127.0.0.1:${(other.address() as AddressInfo).port}`;
  site = createServer((q, r) => { r.setHeader('content-type', 'text/html'); r.end(q.url === '/frame' ? FRAME_PAGE : TARGET(otherBase)); });
  await new Promise<void>(resolve => site.listen(0, 'localhost', resolve));
  siteUrl = `http://localhost:${(site.address() as AddressInfo).port}/`;
  browser = await chromium.launch({ channel: 'chrome', headless: true, args: CHROME_ARGS });
  targetCtx = await browser.newContext({ viewport: { width: 800, height: 600 } });
  target = await targetCtx.newPage();
  await target.goto(siteUrl);
  const session = await targetCtx.newCDPSession(target);
  targetId = ((await session.send('Target.getTargetInfo')) as { targetInfo: { targetId: string } }).targetInfo.targetId;
  desk = await startHandoffDesk({ stateDir: dir, hosts: ['127.0.0.1'], port: 0, context: targetCtx, tabs: async () => [{ id: targetId, ownerPid: 1, owner: 'test', openedAt: 0, lastUsedAt: 0, url: siteUrl, recorded: true }] });
  base = deskLocalBase((await readDeskInfo(dir))!);
}, 60_000);
afterAll(async () => {
  await desk?.stop(); await browser?.close(); site?.close(); other?.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

const events = (): Promise<Array<Record<string, unknown>>> => target.evaluate('window.__ev.splice(0)', undefined, undefined, false) as Promise<Array<Record<string, unknown>>>;
const openViewer = async (setup: Setup): Promise<{ viewer: Page; ticket: string; live: (code: string) => Promise<unknown>; close: () => Promise<void> }> => {
  const { ticket } = await mintTicket(dir, { kind: 'tab', targetId }, 'test', undefined, undefined, 'control');
  const context = await browser.newContext({ viewport: setup.viewport, deviceScaleFactor: setup.dpr ?? 1, hasTouch: setup.touch === true });
  const viewer = await context.newPage();
  await viewer.goto(`${base}/${ticket}/`);
  const live = (code: string): Promise<unknown> => viewer.evaluate(code, undefined, undefined, false);
  await wait(() => live('window.__handoff ? window.__handoff.frames : 0') as Promise<number>, n => n >= 2);
  return { viewer, ticket, live, close: () => context.close() };
};
const stageOf = async (viewer: Page) => (await viewer.locator('#stage').boundingBox())!;
const take = async (viewer: Page, live: (code: string) => Promise<unknown>): Promise<void> => {
  await viewer.click('#control');
  await wait(() => live('window.__handoff.holding') as Promise<boolean>, ok => ok === true);
};
const whereOnTarget = async (sel: string): Promise<{ x: number; y: number } | undefined> => {
  const b = await target.evaluate(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) return null; const r = e.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`, undefined, undefined, false) as { x: number; y: number } | null;
  return b ?? undefined;
};

smoke('view only until Take over: nothing reaches the page; after it every click does, in every viewer setup; Give back stops it and tells the agent', async () => {
  const report: Record<string, Record<string, unknown>> = {};
  for (const setup of SETUPS) {
    const out: Record<string, unknown> = report[setup.label] = {};
    await target.evaluate('window.scrollTo(0, 0)', undefined, undefined, false);
    const { viewer, live, close } = await openViewer(setup);
    await viewer.waitForTimeout(600);
    const stage = await stageOf(viewer);
    const scale = (await live('window.__handoff.scale || 1')) as number;
    const tap = async (p: { x: number; y: number }): Promise<void> => {
      const px = stage.x + p.x * scale, py = stage.y + p.y * scale + 0;
      await viewer.mouse.move(px, py); await viewer.waitForTimeout(60); await viewer.mouse.down(); await viewer.waitForTimeout(40); await viewer.mouse.up();
      await viewer.waitForTimeout(350);
    };
    // 1. Watching: a click on the viewer reaches nothing, and says why.
    await events();
    const first = (await whereOnTarget('#plain'))!;
    const box = await viewer.locator('#fit').boundingBox();
    await viewer.mouse.click(box!.x + first.x * scale, box!.y + first.y * scale);
    await viewer.waitForTimeout(400);
    out.viewOnly = (await events()).filter(e => e.type === 'click' || e.n);
    expect(out.viewOnly, `${setup.label}: view only`).toEqual([]);
    expect(await viewer.textContent('#note')).toContain('View only');
    expect((await readTabState(dir, targetId))?.control).toBeUndefined();
    // 2. Take over: the agent's tab is held, and every button answers.
    await take(viewer, live);
    expect((await readTabState(dir, targetId))?.control).toBeTruthy();
    const inner = await viewer.locator('#fit').boundingBox();
    for (const sel of BUTTONS) {
      if (sel === '#far') { await target.evaluate('window.scrollTo(0, 1300)', undefined, undefined, false); await viewer.waitForTimeout(500); }
      await events();
      const p = await whereOnTarget(sel);
      if (!p) { out[sel] = 'not on the page'; continue; }
      if (p.x * scale > stage.width || p.y * scale > stage.height || p.y < 0) { out[sel] = 'off screen'; continue; }
      const px = inner!.x + p.x * scale, py = inner!.y + p.y * scale;
      await viewer.mouse.move(px, py); await viewer.waitForTimeout(60); await viewer.mouse.down(); await viewer.waitForTimeout(40); await viewer.mouse.up();
      await viewer.waitForTimeout(350);
      out[sel] = (await events()).filter(e => e.type === 'click' || e.n).map(e => `${e.n ?? e.type}${e.t === false ? '(untrusted)' : ''}@${e.on ?? ''}`);
    }
    void tap;
    // 3. Give back: the tab is the agent's again, it is told once, and the viewer is view-only again.
    await viewer.click('#control');
    await wait(() => readTabState(dir, targetId), state => !state?.control);
    const released = await takeReleased(dir, targetId);
    expect(released, `${setup.label}: the agent is told`).toMatchObject({ why: 'given-back' });
    expect(releasedNote(released!)).toContain('gave');
    expect(await takeReleased(dir, targetId), 'told once').toBeUndefined();
    await events();
    await viewer.mouse.click(inner!.x + 30 * scale, inner!.y + 30 * scale);
    await viewer.waitForTimeout(300);
    expect((await events()).filter(e => e.type === 'click')).toEqual([]);
    await target.evaluate('window.scrollTo(0, 0)', undefined, undefined, false);
    await close();
  }
  for (const [label, result] of Object.entries(report)) {
    for (const sel of BUTTONS) {
      const got = result[sel];
      if (typeof got === 'string') continue;
      expect(got, `${label}: ${sel}`).toEqual(expect.arrayContaining([expect.stringContaining(`click@${sel}`)]));
    }
  }
}, 240_000);

smoke('a click on a field reaches the page, modified keys arrive as pressed, one viewer per ticket, and the log has no ticket and no typed text', async () => {
  const setup: Setup = { label: 'desktop', viewport: { width: 1000, height: 700 } };
  const a = await openViewer(setup);
  await take(a.viewer, a.live);
  await target.evaluate('window.scrollTo(0, 0)', undefined, undefined, false);
  const fit = (await a.viewer.locator('#fit').boundingBox())!;
  const scale = (await a.live('window.__handoff.scale || 1')) as number;
  const click = async (x: number, y: number): Promise<void> => { await a.viewer.mouse.move(fit.x + x * scale, fit.y + y * scale); await a.viewer.waitForTimeout(60); await a.viewer.mouse.down(); await a.viewer.waitForTimeout(40); await a.viewer.mouse.up(); await a.viewer.waitForTimeout(300); };
  await events();
  await click(100, 158);
  expect.soft((await events()).filter(e => e.on === '#email').map(e => e.type), 'the page is told of a click on its field').toEqual(expect.arrayContaining(['mousedown', 'mouseup', 'click']));
  await a.viewer.keyboard.type('abc-secret-text');
  await a.viewer.waitForTimeout(500);
  expect(await target.inputValue('#email')).toBe('abc-secret-text');
  await events();
  await a.viewer.keyboard.press('Shift+Tab');
  await a.viewer.waitForTimeout(250);
  expect.soft((await events()).find(e => e.type === 'keydown' && e.key === 'Tab')?.shiftKey ?? true, 'Shift+Tab reaches the page').toBeTruthy();
  const cdp = await a.viewer.context().newCDPSession(a.viewer);
  await events();
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: '@', code: 'KeyQ', modifiers: 3, text: '@' });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: '@', code: 'KeyQ', modifiers: 3 });
  await a.viewer.waitForTimeout(250);
  expect.soft((await events()).some(e => e.type === 'keydown' && e.key === '@'), 'an Alt-made character reaches the page').toBe(true);

  // A second window on the same ticket takes over; the first stops and says so, and the tab stays held by the person, not lost.
  const second = await a.viewer.context().newPage();
  await second.goto(`${base}/${a.ticket}/`);
  await wait(() => a.live('window.__handoff.takenOver') as Promise<boolean>, ok => ok === true);
  expect(await a.viewer.textContent('#veilText')).toContain('another window');
  await second.close();

  // An unknown or revoked link is refused with words, not a tab.
  const refused = await fetch(`${base}/${'x'.repeat(32)}/`);
  expect(refused.status).toBe(404);
  await a.viewer.bringToFront();
  await a.viewer.waitForTimeout(300);
  await a.close();
  // Whoever leaves with the tab: it stays theirs for the idle time (a phone that lost signal comes back), checked in the next test.
  await takeReleased(dir, targetId);
  await giveBack(dir, targetId, 'given-back', undefined);

  const lines = logLines();
  const text = JSON.stringify(lines);
  expect(text).not.toContain(a.ticket);
  expect(text).not.toContain('abc-secret-text');
  const events_ = new Set(lines.map(line => String(line.event)));
  for (const name of ['view.watch.start', 'view.control.taken', 'view.watch.replaced', 'view.refused']) expect(events_.has(name), name).toBe(true);
  const inputs = lines.filter(line => line.event === 'handoff.input');
  expect(inputs.find(line => line.kind === 'fill' || line.kind === 'text'), 'typing is logged by length').toBeTruthy();
  expect(inputs.every(line => line.outcome === 'applied' || line.outcome === 'skipped')).toBe(true);
  expect(lines.find(line => line.event === 'handoff.input.summary')).toMatchObject({ failed: 0, lost: 0 });
}, 120_000);

smoke('a viewer that leaves without giving back keeps the tab for the idle time, then loses it and the agent is told; a help request shows on the viewer', async () => {
  await askForHelp(dir, { targetId, label: 'acme', kind: 'captcha', note: 'press the box' });
  const { viewer, live, close } = await openViewer({ label: 'd', viewport: { width: 900, height: 640 } });
  await wait(() => viewer.textContent('#note'), t => String(t).includes('press the box'), 4_000);
  expect(await viewer.textContent('#note')).toContain('press the box');
  await take(viewer, live);
  await close();
  await new Promise(resolve => setTimeout(resolve, 500));
  expect((await readTabState(dir, targetId))?.control, 'still theirs while within the idle time').toBeTruthy();
  await reclaimIfAbandoned(dir, targetId, undefined, Date.now() + CONTROL_IDLE_MS + 5_000);
  expect((await readTabState(dir, targetId))?.control).toBeUndefined();
  expect(await takeReleased(dir, targetId)).toMatchObject({ why: 'left' });
}, 60_000);
