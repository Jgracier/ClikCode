/** The handoff viewer against a real Chrome, end to end: a real mouse and keyboard on the viewer page, and a target page that records every event
 * it is given (trusted or not, where, on what). Needs Chrome: CLIKCODE_COMPUTER_SMOKE=1. */
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { chromium, type Page } from 'playwright-core';
import { expect, it } from 'vitest';
import type { LiteSocket } from './ws-lite.js';
import { serveLiveView } from './handoff-serve.js';
import { LiveView } from './handoff-live.js';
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
type Setup = { label: string; viewport: { width: number; height: number }; dpr?: number; touch?: boolean; mode?: 'touch' | 'mouse'; resizeTo?: { width: number; height: number } };
const SETUPS: Setup[] = [
  { label: 'desktop 700x520', viewport: { width: 700, height: 520 } },
  { label: 'desktop dpr2 1000x700', viewport: { width: 1000, height: 700 }, dpr: 2 },
  { label: 'desktop resized 700x520 -> 900x640', viewport: { width: 700, height: 520 }, resizeTo: { width: 900, height: 640 } },
  { label: 'phone touch 390x740 dpr3', viewport: { width: 390, height: 740 }, dpr: 3, touch: true, mode: 'touch' },
  { label: 'phone mouse-mode 390x740 dpr3', viewport: { width: 390, height: 740 }, dpr: 3, touch: true, mode: 'mouse' },
];

it.skipIf(process.env.CLIKCODE_COMPUTER_SMOKE !== '1')('every click and key on the viewer reaches the page', async () => {
  const other = createServer((_q, r) => { r.setHeader('content-type', 'text/html'); r.end(FRAME_PAGE); });
  await new Promise<void>(resolve => other.listen(0, '127.0.0.1', resolve));
  const otherBase = `http://127.0.0.1:${(other.address() as AddressInfo).port}`;
  const site = createServer((q, r) => { r.setHeader('content-type', 'text/html'); r.end(q.url === '/frame' ? FRAME_PAGE : TARGET(otherBase)); });
  await new Promise<void>(resolve => site.listen(0, 'localhost', resolve));
  const browser = await chromium.launch({ channel: 'chrome', headless: true, args: CHROME_ARGS });
  const report: Record<string, Record<string, unknown>> = {};
  try {
    for (const setup of SETUPS) {
      const out: Record<string, unknown> = report[setup.label] = {};
      const target = await (await browser.newContext({ viewport: { width: 800, height: 600 } })).newPage();
      await target.goto(`http://localhost:${(site.address() as AddressInfo).port}/`);
      const served = await serveLiveView({ host: '127.0.0.1', page: async () => target });
      const context = await browser.newContext({ viewport: setup.viewport, deviceScaleFactor: setup.dpr ?? 1, hasTouch: setup.touch === true });
      if (setup.mode) await context.addInitScript(`localStorage.setItem('clikcode-handoff-mode', '${setup.mode}')`);
      const viewer = await context.newPage();
      const cdp = await context.newCDPSession(viewer);
      await viewer.goto(served.address);
      const live = (code: string): Promise<unknown> => viewer.evaluate(code, undefined, undefined, false);
      await wait(() => live('window.__handoff ? window.__handoff.frames : 0') as Promise<number>, n => n >= 2);
      if (setup.resizeTo) { await viewer.setViewportSize(setup.resizeTo); }
      await viewer.waitForTimeout(1000);
      const events = (): Promise<Array<Record<string, unknown>>> => target.evaluate('window.__ev.splice(0)', undefined, undefined, false) as Promise<Array<Record<string, unknown>>>;
      const stage = (await viewer.locator('#stage').boundingBox())!;
      const scale = (await live('window.__handoff.scale || 1')) as number;
      const tap = async (p: { x: number; y: number }): Promise<void> => {
        const px = stage.x + p.x, py = stage.y + p.y;
        if (setup.touch && setup.mode === 'touch') {
          await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: px, y: py }] });
          await viewer.waitForTimeout(70);
          await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        } else if (setup.touch) {
          await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: px, y: py }] });
          await viewer.waitForTimeout(70);
          await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        } else { await viewer.mouse.move(px, py); await viewer.waitForTimeout(60); await viewer.mouse.down(); await viewer.waitForTimeout(40); await viewer.mouse.up(); }
        await viewer.waitForTimeout(350);
      };
      // Where an element is on the target as laid out for this viewer (its own pixels, in the layout viewport).
      const where = async (sel: string): Promise<{ x: number; y: number } | undefined> => {
        const b = await target.evaluate(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) return null; const r = e.getBoundingClientRect(); const v = visualViewport; return { x: (r.left + r.width / 2 - v.offsetLeft) * v.scale, y: (r.top + r.height / 2 - v.offsetTop) * v.scale }; })()`, undefined, undefined, false) as { x: number; y: number } | null;
        return b ?? undefined;
      };
      out.layout = await target.evaluate('({ w: innerWidth, h: innerHeight, vv: visualViewport.scale, touch: navigator.maxTouchPoints })', undefined, undefined, false);
      for (const sel of BUTTONS) {
        if (sel === '#far') { await target.evaluate('window.scrollTo(0, 1300)', undefined, undefined, false); await viewer.waitForTimeout(500); }
        await events();
        const p = await where(sel);
        if (!p) { out[sel] = 'not on the page'; continue; }
        if (p.x > stage.width || p.y > stage.height || p.y < 0) { out[sel] = `off screen at ${Math.round(p.x)},${Math.round(p.y)} (stage ${stage.width}x${stage.height})`; continue; }
        await tap(p);
        out[sel] = (await events()).filter(e => e.type === 'click' || e.n).map(e => `${e.n ?? e.type}${e.t === false ? '(untrusted)' : ''}@${e.on ?? ''}`);
      }
      out.scale = scale;
      await served.stop();
      await context.close();
    }
    // Every button answered, in every setup: a pointer or a finger, at 1x and 3x, resized, scrolled, a button that moved after load.
    for (const [label, result] of Object.entries(report)) {
      for (const sel of BUTTONS) {
        const got = result[sel];
        if (typeof got === 'string') continue; // off the screen in this layout: not tested here
        expect(got, `${label}: ${sel}`).toEqual(expect.arrayContaining([expect.stringContaining(`click@${sel}`)]));
      }
    }
  } finally { await browser.close(); site.close(); other.close(); }
  expect(report).toBeTruthy();
}, 180_000);

/** The things a person does on a field and on the keyboard, which the matrix above does not: a click on a field is a click on the page too (a list that
 * opens, a date that picks), the keys with a modifier arrive as pressed, and a link that dropped and came back does not leave the picture dimmed. */
it.skipIf(process.env.CLIKCODE_COMPUTER_SMOKE !== '1')('a click on a field reaches the page, modified keys arrive as pressed, and a reconnect clears the veil', async () => {
  const site = createServer((_q, r) => { r.setHeader('content-type', 'text/html'); r.end(`<!doctype html><body style="margin:0"><input id="f" style="position:absolute;left:20px;top:20px;width:260px;height:36px"><input id="g" style="position:absolute;left:20px;top:80px;width:260px;height:36px"><button id="b" style="position:absolute;left:20px;top:140px;width:120px;height:40px">B</button><script>window.__ev=[];const d=e=>e?(e.id?'#'+e.id:e.tagName):'';for(const t of ['mousedown','mouseup','click','keydown','input','focusin'])addEventListener(t,e=>window.__ev.push({type:t,on:d(e.target),key:e.key,shift:e.shiftKey,alt:e.altKey,ctrl:e.ctrlKey}),true)</script>`); });
  await new Promise<void>(resolve => site.listen(0, 'localhost', resolve));
  process.env.CLIKCODE_HOME = mkdtempSync(join(tmpdir(), 'clikcode-input-'));
  process.env.CLIKCODE_LIFECYCLE_LOG = '1';
  const browser = await chromium.launch({ channel: 'chrome', headless: true, args: CHROME_ARGS });
  try {
    const target = await (await browser.newContext({ viewport: { width: 800, height: 600 } })).newPage();
    await target.goto(`http://localhost:${(site.address() as AddressInfo).port}/`);
    const served = await serveLiveView({ host: '127.0.0.1', page: async () => target });
    const viewer = await (await browser.newContext({ viewport: { width: 700, height: 520 } })).newPage();
    await viewer.goto(served.address);
    const live = (code: string): Promise<unknown> => viewer.evaluate(code, undefined, undefined, false);
    await wait(() => live('window.__handoff ? window.__handoff.overlays : 0') as Promise<number>, n => n >= 2);
    const events = (): Promise<Array<Record<string, unknown>>> => target.evaluate('window.__ev.splice(0)', undefined, undefined, false) as Promise<Array<Record<string, unknown>>>;
    const stage = (await viewer.locator('#stage').boundingBox())!;
    const click = async (x: number, y: number): Promise<void> => { await viewer.mouse.move(stage.x + x, stage.y + y); await viewer.waitForTimeout(60); await viewer.mouse.down(); await viewer.waitForTimeout(40); await viewer.mouse.up(); await viewer.waitForTimeout(300); };

    await events();
    await click(100, 38);
    const onField = (await events()).filter(e => e.on === '#f').map(e => e.type);
    expect.soft(onField, 'the page is told of a click on its field').toEqual(expect.arrayContaining(['mousedown', 'mouseup', 'click']));
    await viewer.keyboard.type('abc');
    await viewer.waitForTimeout(400);
    expect(await target.inputValue('#f')).toBe('abc');

    // Shift+Tab goes back, Tab goes on: the page hears the Shift.
    await click(60, 160);
    await events();
    await viewer.keyboard.press('Shift+Tab');
    await viewer.waitForTimeout(250);
    expect.soft((await events()).find(e => e.type === 'keydown' && e.key === 'Tab')?.shift, 'Shift+Tab reaches the page with Shift').toBe(true);
    // A character made with Alt (an Option or AltGr key: the @ of a German keyboard) is a character, not a shortcut.
    const cdp = await viewer.context().newCDPSession(viewer);
    await events();
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: '@', code: 'KeyQ', modifiers: 3, text: '@' });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: '@', code: 'KeyQ', modifiers: 3 });
    await viewer.waitForTimeout(250);
    expect.soft((await events()).some(e => e.type === 'keydown' && e.key === '@'), 'an Alt-made character reaches the page').toBe(true);

    // The link drops and comes back: the picture is not left dimmed with "Reconnecting…".
    served.reconnect();
    await wait(() => live('window.__handoff.connected') as Promise<boolean>, ok => ok === false, 3_000);
    await wait(() => live('window.__handoff.connected') as Promise<boolean>, ok => ok === true);
    await viewer.waitForTimeout(800);
    expect.soft(await live("document.getElementById('veil').classList.contains('on')"), 'veil cleared once frames flow again').toBe(false);
    await served.stop();

    // Every press and key is in the log as received and applied, with where it landed and what it hit, and the words typed are not.
    const lines = readFileSync(lifecycleLogPath(), 'utf8').trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>);
    const inputs = lines.filter(line => line.event === 'handoff.input');
    const press = inputs.find(line => line.kind === 'mouse' && line.k === 'd');
    expect(press, 'the first press is logged').toMatchObject({ outcome: 'applied', button: 'left', hit: 'input[text]' });
    expect(typeof press?.x === 'number' && typeof press?.y === 'number' && typeof press?.q === 'number').toBe(true);
    expect(inputs.find(line => line.kind === 'fill'), 'typing is logged by length').toMatchObject({ outcome: 'applied', chars: 1 });
    expect(inputs.every(line => line.outcome === 'applied' || line.outcome === 'skipped')).toBe(true);
    expect(JSON.stringify(lines)).not.toContain('abc');
    expect(lines.find(line => line.event === 'handoff.input.summary')).toMatchObject({ failed: 0, lost: 0 });

    // A number that jumps is input that never arrived: said, with which ones.
    const other = fakeSocket();
    const view = new LiveView(target, other.socket, () => undefined);
    await view.start();
    other.say({ t: 'hello', w: 800, h: 600, dpr: 1 });
    other.say({ t: 'mouse', k: 'd', b: 0, x: 40, y: 40, q: 1 });
    other.say({ t: 'mouse', k: 'u', b: 0, x: 40, y: 40, q: 5 });
    await new Promise(resolve => setTimeout(resolve, 400));
    await view.stop();
    const after = readFileSync(lifecycleLogPath(), 'utf8').trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>);
    expect(after.find(line => line.event === 'handoff.input.gap')).toMatchObject({ from: 2, to: 4 });
  } finally { await browser.close(); site.close(); }
}, 90_000);

function fakeSocket(): { socket: LiteSocket; say: (message: Record<string, unknown>) => void } {
  let handler: ((data: string | Buffer, binary: boolean) => void) | undefined;
  const socket: LiteSocket = { send: () => undefined, close: () => undefined, buffered: 0, closed: false, onMessage: h => { handler = h; }, onClose: () => undefined };
  return { socket, say: message => handler?.(JSON.stringify(message), false) };
}
