import { describe, expect, it } from 'vitest';
import { browsersOverview, browsersText, pickTab, processAgeMs } from './browsers-overview.js';
import type { TabView } from './tab-registry.js';

const NOW = 10_000_000;
const view = (change: Partial<TabView>): TabView => ({ id: 'AAAA1111', ownerPid: 0, owner: 'worker 1', openedAt: NOW - 600_000, lastUsedAt: NOW - 30_000, url: 'https://example.com/', recorded: true, ...change });

describe('the browsers list', () => {
  const deps = {
    now: NOW,
    tabs: async () => [
      view({ id: 'AAAA1111', tab: 'signup', ownerPid: 41, owner: 'worker 41 (session 9d0c4a35)', url: 'https://signin.aws.amazon.com/oauth?code=SECRET&state=x', title: 'Sign in' }),
      view({ id: 'BBBB2222', ownerPid: 0, owner: 'parked by worker 7', parked: true, egress: 'prod', url: 'https://dash.example.com/keys' }),
      view({ id: 'CCCC3333', owner: 'not recorded (opened before tracking)', recorded: false, url: 'about:blank' }),
    ],
    hostPid: async () => 99,
    display: async () => 'hidden' as const,
    measure: () => ({ renderers: 7, bytes: 3 * 2 ** 30 }),
    ageOf: () => 2 * 3_600_000,
    desk: async () => ({ info: { pid: 99, host: '100.1.2.3', port: 4000 }, states: [{ targetId: 'BBBB2222', help: { label: 'AWS', kind: 'captcha' as const, since: NOW - 300_000 } }, { targetId: 'AAAA1111', control: { since: NOW - 60_000, beat: NOW - 1000, viewer: 'phone' } }] }),
    chats: async () => new Map([[41, '9d0c4a35-1abf']]),
    alive: (pid: number) => pid === 41,
    notices: async () => [],
  };

  it('joins the records, the browser\'s pages and the desk, with totals', async () => {
    const overview = await browsersOverview('/nowhere', deps);
    expect(overview.totals).toEqual({ tabs: 3, asking: 1, longestAskMs: 300_000, unrecorded: 1 });
    expect(overview).toMatchObject({ running: true, display: 'hidden', hostPid: 99, renderers: 7, ageMs: 7_200_000, desk: true });
    expect(overview.tabs[0]!.url).toBe('https://signin.aws.amazon.com/oauth?…');
    expect(JSON.stringify(overview)).not.toContain('SECRET');
    expect(overview.tabs[0]).toMatchObject({ n: 1, name: 'signup', chat: '9d0c4a35-1abf', ownerAlive: true, userHolds: true, idleMs: 30_000 });
    expect(overview.tabs[1]).toMatchObject({ parked: true, egress: 'prod', help: { label: 'AWS', kind: 'captcha', askedMs: 300_000 } });
    const text = browsersText(overview, 'how');
    expect(text).toContain('3 tabs open, 1 asking for you (longest 5m), 1 unrecorded · window hidden (virtual display), up 2h, 7 renderers, 3.0 GB');
    expect(text).toContain('"signup" · chat 9d0c4a35');
    expect(text).toContain('ASKS FOR YOU 5m: AWS [captcha]');
    expect(text).toContain('unrecorded');
    expect(text.trim().endsWith('how')).toBe(true);
  });

  it('lists open notices under their own heading, with or without a browser', async () => {
    const notice = { key: 'clikdeploy-unlock', title: 'Writes held', message: 'Renew the unlock.', createdAt: NOW - 120_000, updatedAt: NOW, count: 3 };
    const overview = await browsersOverview('/nowhere', { ...deps, notices: async () => [notice] });
    expect(overview.notices).toEqual([notice]);
    const text = browsersText(overview, 'how', { now: NOW, dismiss: 'Dismiss one: /browsers dismiss <key>' });
    expect(text).toContain('Notices (1):\n  Writes held: Renew the unlock. (2 min, said 3 times; key clikdeploy-unlock)\n  Dismiss one: /browsers dismiss <key>');
    const stopped = await browsersOverview('/nowhere', { ...deps, tabs: async () => undefined, notices: async () => [notice] });
    expect(browsersText(stopped, 'how', { now: NOW })).toMatch(/^Notices \(1\):[\s\S]*not running/);
  });

  it('names a tab by number, name or id', async () => {
    const overview = await browsersOverview('/nowhere', deps);
    expect(pickTab(overview, '2').id).toBe('BBBB2222');
    expect(pickTab(overview, 'signup').id).toBe('AAAA1111');
    expect(pickTab(overview, 'cccc').id).toBe('CCCC3333');
    expect(() => pickTab(overview, '9')).toThrow(/No open tab/);
  });

  it('says so when no browser runs', async () => {
    const overview = await browsersOverview('/nowhere', { ...deps, tabs: async () => undefined, hostPid: async () => undefined });
    expect(overview.running).toBe(false);
    expect(browsersText(overview, 'how')).toMatch(/not running/);
  });

  it('reads a process age from /proc', () => {
    const files: Record<string, string> = { '/proc/5/stat': `5 (chrome (x)) S ${'0 '.repeat(18)}10000 rest`, '/proc/uptime': '200.00 1.0' };
    expect(processAgeMs(5, file => files[file]!)).toBe(100_000);
  });
});
