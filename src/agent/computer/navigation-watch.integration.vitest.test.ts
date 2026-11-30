import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { chromium, type Browser, type Page } from 'playwright-core';
import { sleep } from '../../runtime/sleep.js';
import { navigationError, watchNavigations } from './navigation-watch.js';

// A second process attaching to a Chrome where one tab's navigation is pending waits for that navigation to end: Chrome holds the new
// session's commands to that tab, and connectOverCDP waits for every tab (2026-11-30: 2.8 s alone, 39.8 s beside a stuck tab).
const chrome = ['/usr/bin/google-chrome', '/usr/bin/chromium'].find(existsSync);
const smoke = process.env.CLIKCODE_COMPUTER_SMOKE === '1' && !!chrome;
/** TEST-NET-1: routed nowhere, so the connection attempt is never answered (the way https://upcity.com behaves). */
const NEVER_CONNECTS = 'http://192.0.2.1/';

let profile = '';
let endpoint = '';
let stop = (): void => {};
const held: Socket[] = [];
const silent = createServer(socket => { held.push(socket); });

beforeAll(async () => {
  if (!smoke) return;
  await new Promise<void>(resolve => silent.listen(0, '127.0.0.1', resolve));
  profile = mkdtempSync(join(tmpdir(), 'clikcode-navwatch-'));
  const child = spawn(chrome!, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', 'about:blank'], { stdio: 'ignore' });
  stop = () => child.kill('SIGTERM');
  for (let i = 0; i < 100 && !endpoint; i++) {
    await sleep(100);
    try { endpoint = `http://127.0.0.1:${Number(readFileSync(join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0])}`; } catch { /* not written yet */ }
  }
});

afterAll(async () => {
  stop();
  for (const socket of held) socket.destroy();
  silent.close();
  await sleep(300);
  if (profile) rmSync(profile, { recursive: true, force: true });
});

async function stuckTab(): Promise<{ owner: Browser; page: Page }> {
  const owner = await chromium.connectOverCDP(endpoint, { timeout: 8_000 });
  const page = await owner.contexts()[0]!.newPage();
  return { owner, page };
}

/** How long a second connection takes to attach. */
async function attachMs(): Promise<number> {
  const began = Date.now();
  const other = await chromium.connectOverCDP(endpoint, { timeout: 15_000 });
  const ms = Date.now() - began;
  await other.close();
  return ms;
}

it.skipIf(!smoke)('stops a navigation whose host never accepts a connection, so another process attaches at once', async () => {
  const { owner, page } = await stuckTab();
  try {
    expect(await watchNavigations(page, 1_500)).toBe(true);
    const began = Date.now();
    const going = page.goto(NEVER_CONNECTS, { timeout: 20_000 }).then(() => undefined, (error: unknown) => error);
    await sleep(300);
    // Without the watch this waits the whole 20 s goto (and Chrome's own connect timeout behind it).
    expect(await attachMs()).toBeLessThan(5_000);
    const error = await going;
    expect(Date.now() - began).toBeLessThan(5_000);
    expect((await navigationError(page, error)).message).toContain('192.0.2.1 did not accept a connection in 2s');
  } finally { await owner.close(); }
}, 40_000);

it.skipIf(!smoke)('stops a navigation the caller gave up on (a host that accepts and never answers)', async () => {
  const { owner, page } = await stuckTab();
  try {
    expect(await watchNavigations(page, 1_500)).toBe(true);
    const address = silent.address() as { port: number };
    const error = await page.goto(`http://127.0.0.1:${address.port}/`, { timeout: 2_500 }).then(() => undefined, (e: unknown) => e);
    expect(String(error)).toMatch(/Timeout/);
    // The connection was made, so the watch left it; the goto gave up, and its navigation is stopped now.
    const said = await navigationError(page, error);
    expect(said.message).toMatch(/Timeout/);
    expect(await attachMs()).toBeLessThan(3_000);
  } finally { await owner.close(); }
}, 40_000);
