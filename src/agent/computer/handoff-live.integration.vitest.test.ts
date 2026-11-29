/** A watched tab driven the way the ClikDeploy remote desktop drives it: physical keys with shortcuts, the viewer's clipboard, double clicks, and a
 * select whose list shows in the page's own frames. Needs Chrome: CLIKCODE_COMPUTER_SMOKE=1. */
import { expect, it } from 'vitest';
import { chromium } from 'playwright-core';
import { LiveView } from './handoff-live.js';
import type { LiteSocket } from './ws-lite.js';

const PAGE = `<!doctype html><body style="margin:0;font:16px sans-serif">
<input id="a" style="position:absolute;left:20px;top:20px;width:300px;height:30px">
<p id="word" style="position:absolute;left:20px;top:80px;margin:0">hello world</p>
<select id="s" style="position:absolute;left:20px;top:140px;width:200px;height:30px"><option value="1">One</option><option value="2">Two</option><option value="3">Three</option></select>
<script>document.getElementById('s').addEventListener('change', e => { document.title = 'changed ' + e.target.value; });</script>`;

function fakeSocket(): { socket: LiteSocket; inbox: Array<Record<string, unknown>>; say: (message: Record<string, unknown>) => void } {
  const inbox: Array<Record<string, unknown>> = [];
  let handler: ((data: string | Buffer, binary: boolean) => void) | undefined;
  const socket: LiteSocket = {
    send: data => { if (typeof data === 'string') inbox.push(JSON.parse(data) as Record<string, unknown>); },
    close: () => undefined, buffered: 0, closed: false,
    onMessage: h => { handler = h; }, onClose: () => undefined,
  };
  return { socket, inbox, say: message => handler?.(JSON.stringify(message), false) };
}

const settle = (ms = 150): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

it.skipIf(process.env.CLIKCODE_COMPUTER_SMOKE !== '1')('takes keys, shortcuts, the viewer clipboard, double clicks and selects in a watched tab', async () => {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  try {
    const page = await (await browser.newContext({ viewport: { width: 800, height: 600 } })).newPage();
    await page.setContent(PAGE);
    const { socket, inbox, say } = fakeSocket();
    const view = new LiveView(page, socket, () => undefined, () => undefined, { watch: true });
    await view.start();
    expect(inbox).toContainEqual({ t: 'caps', input: 3 });
    say({ t: 'hello', w: 800, h: 600, dpr: 1 });
    const press = (code: string, down = true) => say({ t: 'press', code, down });
    const tap = (code: string) => { press(code); press(code, false); };
    const click = (x: number, y: number) => { say({ t: 'mouse', k: 'd', x, y, b: 0 }); say({ t: 'mouse', k: 'u', x, y, b: 0 }); };

    // Typing with Shift, then select all and copy: the copy reaches the viewer.
    click(100, 35);
    press('ShiftLeft'); tap('KeyH'); press('ShiftLeft', false); tap('KeyI'); tap('Digit1');
    await settle();
    expect(await page.inputValue('#a')).toBe('Hi1');
    // A typed run goes in at once.
    say({ t: 'text', s: ' there' });
    await settle();
    expect(await page.inputValue('#a')).toBe('Hi1 there');
    say({ t: 'text', s: '' }); say({ t: 'text', s: 'x'.repeat(4001) });
    await settle();
    expect(await page.inputValue('#a')).toBe('Hi1 there');
    press('ControlLeft'); tap('KeyA'); tap('KeyC'); press('ControlLeft', false);
    await settle();
    expect(inbox).toContainEqual({ t: 'copied', s: 'Hi1 there' });

    // Paste puts in the viewer's clipboard, replacing the selection.
    say({ t: 'clip', s: 'from phone' });
    press('ControlLeft'); tap('KeyA'); tap('KeyV'); press('ControlLeft', false);
    tap('Backspace');
    await settle();
    expect(await page.inputValue('#a')).toBe('from phon');

    // A double click selects a word.
    click(40, 88); click(40, 88);
    await settle();
    expect(await page.evaluate(() => String(getSelection()))).toBe('hello');

    // A select opens as a list drawn in the page, and choosing from it sets the select.
    click(100, 155);
    await settle();
    expect(await page.evaluate(() => document.documentElement.lastElementChild?.tagName)).toBe('DIV');
    click(60, 170 + 32 + 14);
    await settle();
    expect(await page.title()).toMatch(/^changed [23]$/);
    expect(await page.evaluate(() => document.documentElement.lastElementChild?.tagName)).toBe('BODY');
    await view.stop();
  } finally {
    await browser.close();
  }
}, 60_000);
