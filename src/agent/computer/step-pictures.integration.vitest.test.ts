/** Step pictures in real Chrome: a key on the page, typed values and code blocks are painted over, and the page is left as it was.
 * Opt in with CLIKCODE_COMPUTER_SMOKE=1. */
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type Browser } from 'playwright-core';
import { afterAll, beforeAll, describe as describe_, expect, it } from 'vitest';
import { forgetSecrets, registerSecret } from './secret-scrubber.js';
import { coveredPicture, recordStepPicture } from './step-pictures.js';

const enabled = process.env.CLIKCODE_COMPUTER_SMOKE === '1';
const describe = enabled ? describe_ : describe_.skip;
const KEY = '0123456789abcdef0123456789abcdef01234567';
let browser: Browser | undefined;

beforeAll(async () => { if (enabled) browser = await chromium.launch({ channel: 'chrome', headless: process.env.CLIKCODE_BROWSER_HEADLESS === '1' }); });
afterAll(async () => { await browser?.close(); forgetSecrets(); });

const box = (id: string, inner: string, top: number): string => `<div id="${id}" style="position:absolute;left:20px;top:${top}px;width:500px;height:60px;background:#ff0000;color:#ffffff;font:24px sans-serif">${inner}</div>`;

/** The colour at the middle of an element, read from the picture itself. */
async function colourAt(picture: Buffer, x: number, y: number): Promise<number[]> {
  const viewer = await browser!.newPage();
  await viewer.setContent(`<img id="i" src="data:image/jpeg;base64,${picture.toString('base64')}">`);
  await viewer.waitForFunction(() => (document.getElementById('i') as HTMLImageElement).complete);
  const rgb = await viewer.evaluate(({ x, y }) => {
    const img = document.getElementById('i') as HTMLImageElement;
    const canvas = document.createElement('canvas');
    canvas.width = img.naturalWidth; canvas.height = img.naturalHeight;
    const g = canvas.getContext('2d')!; g.drawImage(img, 0, 0);
    return Array.from(g.getImageData(x, y, 1, 1).data.slice(0, 3));
  }, { x, y });
  await viewer.close();
  return rgb;
}

describe('step pictures in real Chrome', () => {
  it('paints over a key, a held secret, a field and a code block, and leaves plain text and the page as they were', async () => {
    const page = await browser!.newPage({ viewport: { width: 800, height: 600 } });
    registerSecret('held-secret-value-77');
    await page.setContent(`<!doctype html><body style="margin:0">${box('key', `<span>${KEY}</span>`, 20)}${box('held', 'held-secret-value-77', 100)}${box('plain', 'Create a new API key', 180)}${box('field', '<input value="typed" style="width:400px;height:40px">', 260)}${box('code', '<code>ordinary</code>', 340)}</body>`);
    const shot = await coveredPicture(page);
    if (!('bytes' in shot)) throw new Error(shot.withheld);
    expect(shot.covered).toBeGreaterThanOrEqual(2);
    const dark = (rgb: number[]) => rgb.every(c => c < 60);
    expect(dark(await colourAt(shot.bytes, 60, 32))).toBe(true);
    expect(dark(await colourAt(shot.bytes, 60, 130))).toBe(true);
    expect(dark(await colourAt(shot.bytes, 200, 285))).toBe(true);
    expect(dark(await colourAt(shot.bytes, 40, 352))).toBe(true);
    const plain = await colourAt(shot.bytes, 480, 210);
    expect(plain[0]).toBeGreaterThan(200);
    expect(await page.evaluate(() => document.querySelectorAll('[data-clikcode-picture], [data-clikcode-cover]').length)).toBe(0);
    await page.close();
  });

  it('writes the picture and its index line, naming the page without its query', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'clikcode-step-pictures-'));
    const page = await browser!.newPage();
    await page.goto('data:text/html,<p>hello</p>');
    await recordStepPicture(dir, 'click', page, new Date('2026-12-20T10:00:00Z'));
    const lines = (await readFile(join(dir, 'index.jsonl'), 'utf8')).trim().split('\n').map(l => JSON.parse(l));
    expect(lines).toEqual([{ at: '2026-12-20T10:00:00.000Z', action: 'click', page: 'data:', file: `${Date.parse('2026-12-20T10:00:00Z')}-click.jpg` }]);
    expect(await readdir(dir)).toContain(lines[0].file);
    await page.close();
    await rm(dir, { recursive: true, force: true });
  });
});
