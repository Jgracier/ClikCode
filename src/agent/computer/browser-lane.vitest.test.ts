import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { allLanes, browserLane, laneDir, laneUnit, withLane } from './browser-lane.js';
import { browserHostLaunch, scopeLeftovers } from './browser-host-scope.js';
import { computerHostFile, computerProfile, separateProfileDir } from './browser-host.js';
import { hostStatusFile } from './browser-launch.js';
import { janitorTick, recycleFile, recycleLimits } from './browser-janitor.js';
import { readTabRecords, writeTabRecord, type TabRecord } from './tab-registry.js';
import { browsersOverview, browsersText } from './browsers-overview.js';
import { egressSocketPath, readHostJson } from './egress-host.js';

const GIB = 2 ** 30;
const now = 10_000_000_000;
const rec = (id: string, over: Partial<TabRecord> = {}): TabRecord => ({ id, ownerPid: process.pid, owner: 'worker', openedAt: now - 3_600_000, lastUsedAt: now - 60_000, url: `https://x.test/${id}`, tab: id, ...over });

let stateDir: string;
beforeEach(async () => { stateDir = await mkdtemp(path.join(tmpdir(), 'ck-lane-')); vi.stubEnv('CLIKCODE_BROWSER_LANE', ''); });
afterEach(async () => { vi.unstubAllEnvs(); await rm(stateDir, { recursive: true, force: true }); });

describe('lane names', () => {
  it('is main when unset, empty or main', () => {
    expect(browserLane({})).toBe('main');
    expect(browserLane({ CLIKCODE_BROWSER_LANE: '' })).toBe('main');
    expect(browserLane({ CLIKCODE_BROWSER_LANE: 'main' })).toBe('main');
    expect(browserLane({ CLIKCODE_BROWSER_LANE: 'loop' })).toBe('loop');
    expect(browserLane({ CLIKCODE_BROWSER_LANE: 'a-1' })).toBe('a-1');
  });
  it('reads the process environment at call time', () => {
    expect(browserLane()).toBe('main');
    vi.stubEnv('CLIKCODE_BROWSER_LANE', 'loop');
    expect(browserLane()).toBe('loop');
  });
  it('throws on a name that is not a lane, never falling back', () => {
    for (const bad of ['Loop', '-x', 'a/b', '..', 'a b', 'x'.repeat(25), 'ü']) {
      expect(() => browserLane({ CLIKCODE_BROWSER_LANE: bad })).toThrow(/not a browser lane name/);
    }
    expect(() => laneDir(stateDir, '../x')).toThrow();
    expect(browserLane({ CLIKCODE_BROWSER_LANE: 'x'.repeat(24) })).toHaveLength(24);
  });
  it('withLane scopes a lane to one call without touching the environment', async () => {
    expect(await withLane('loop', async () => browserLane())).toBe('loop');
    expect(browserLane()).toBe('main');
  });
});

describe('lane paths', () => {
  it('keeps the main lane exactly where it always was', () => {
    expect(laneDir('/s')).toBe('/s/computer');
    expect(computerProfile('/s')).toBe('/s/computer/chrome');
    expect(computerHostFile('/s')).toBe('/s/computer/host.json');
    expect(separateProfileDir('/s', 'p')).toBe('/s/computer/profiles/p');
    expect(hostStatusFile('/s')).toBe('/s/computer/host-status.json');
    expect(recycleFile('/s')).toBe('/s/computer/recycle.json');
    expect(egressSocketPath('/s', 5)).toBe('/s/computer/egress-5.sock');
    expect(laneUnit()).toBe('clikcode-browser-host');
  });
  it('gives another lane its own profile, host.json, status, recycle file, tabs, socket and unit', () => {
    vi.stubEnv('CLIKCODE_BROWSER_LANE', 'loop');
    expect(computerProfile('/s')).toBe('/s/computer/lanes/loop/chrome');
    expect(computerHostFile('/s')).toBe('/s/computer/lanes/loop/host.json');
    expect(separateProfileDir('/s', 'p')).toBe('/s/computer/lanes/loop/profiles/p');
    expect(hostStatusFile('/s')).toBe('/s/computer/lanes/loop/host-status.json');
    expect(recycleFile('/s')).toBe('/s/computer/lanes/loop/recycle.json');
    expect(egressSocketPath('/s', 5)).toBe('/s/computer/lanes/loop/egress-5.sock');
    expect(laneUnit()).toBe('clikcode-browser-host-loop');
    expect(computerProfile('/s', 'main')).toBe('/s/computer/chrome');
  });
  it('reads host.json of its own lane', async () => {
    await mkdir(laneDir(stateDir, 'loop'), { recursive: true });
    await writeFile(computerHostFile(stateDir, 'loop'), '{"pid":7}');
    expect(await readHostJson(stateDir)().catch(() => 'none')).toBe('none');
    vi.stubEnv('CLIKCODE_BROWSER_LANE', 'loop');
    expect(await readHostJson(stateDir)()).toBe('{"pid":7}');
  });
  it('lists the lanes that exist, main first', async () => {
    await mkdir(laneDir(stateDir, 'zeta'), { recursive: true });
    await mkdir(laneDir(stateDir, 'loop'), { recursive: true });
    await mkdir(path.join(stateDir, 'computer', 'lanes', 'Bad Name'), { recursive: true });
    expect(await allLanes(stateDir)).toEqual(['main', 'loop', 'zeta']);
  });
});

describe('the host unit', () => {
  const base = { platform: 'linux' as const, cgroup: '0::/user.slice/user-1000.slice/user@1000.service/app.slice/x.scope\n', uid: 1000, cwd: '/w', busExists: () => true };
  it('names the lane in the unit and carries the lane to the service host', () => {
    const scope = browserHostLaunch(['node'], { ...base, env: { CLIKCODE_BROWSER_LANE: 'loop' } })!;
    expect(scope.argv).toContain('--unit=clikcode-browser-host-loop');
    expect(scope.env.CLIKCODE_BROWSER_LANE).toBe('loop');
    const service = browserHostLaunch(['node'], { ...base, cgroup: '0::/user.slice/session-3.scope\n', env: { CLIKCODE_BROWSER_LANE: 'loop' } })!;
    expect(service.argv).toContain('--setenv=CLIKCODE_BROWSER_LANE=loop');
    expect(browserHostLaunch(['node'], { ...base, env: {} })!.argv).toContain('--unit=clikcode-browser-host');
  });
  it('finds leftovers only in the lane\'s own unit', () => {
    const dir = '0::/app.slice/clikcode-browser-host-loop.service\n';
    const procs = (text: string) => () => text;
    expect(scopeLeftovers(dir, procs('10\n11\n'), 10, 'clikcode-browser-host-loop')).toEqual([11]);
    expect(scopeLeftovers(dir, procs('10\n11\n'), 10, 'clikcode-browser-host')).toEqual([]);
  });
});

describe('two lanes side by side', () => {
  it('keeps tab records apart', async () => {
    await mkdir(laneDir(stateDir), { recursive: true });
    await writeTabRecord(stateDir, rec('MAIN1'));
    vi.stubEnv('CLIKCODE_BROWSER_LANE', 'loop');
    await writeTabRecord(stateDir, rec('LOOP1'));
    expect((await readTabRecords(stateDir)).map(r => r.id)).toEqual(['LOOP1']);
    expect((await readTabRecords(stateDir, 'main')).map(r => r.id)).toEqual(['MAIN1']);
  });

  it('a janitor over the ceiling in one lane recycles only that lane', async () => {
    await mkdir(laneDir(stateDir, 'main'), { recursive: true });
    await mkdir(laneDir(stateDir, 'loop'), { recursive: true });
    vi.stubEnv('CLIKCODE_BROWSER_LANE', 'main');
    await writeTabRecord(stateDir, rec('MAIN1'));
    vi.stubEnv('CLIKCODE_BROWSER_LANE', 'loop');
    await writeTabRecord(stateDir, rec('LOOP1'));
    await writeFile(recycleFile(stateDir, 'main'), '{"at":1,"tabs":[]}');
    vi.stubEnv('CLIKCODE_BROWSER_LANE', 'main');
    let recycled = 0;
    // Lane loop is over the ceiling; its host (lane loop) ticks.
    const reason = await janitorTick({ stateDir, lane: 'loop', hostPid: 1, now: () => now, recycle: async () => { recycled++; }, measure: () => ({ renderers: 80, bytes: 9 * GIB }), limits: recycleLimits({}), current: async () => true });
    expect(reason).toMatch(/renderers/);
    expect(recycled).toBe(1);
    const saved = JSON.parse(await readFile(recycleFile(stateDir, 'loop'), 'utf8')) as { tabs: Array<{ tab: string }> };
    expect(saved.tabs.map(t => t.tab)).toEqual(['LOOP1']);
    // The main lane's records and recycle file were not touched.
    expect(await readFile(recycleFile(stateDir, 'main'), 'utf8')).toBe('{"at":1,"tabs":[]}');
    expect((await readTabRecords(stateDir, 'main')).map(r => r.id)).toEqual(['MAIN1']);
  });

  it('lists tabs from every lane with the lane on each row, and finds a tab in any lane', async () => {
    await mkdir(laneDir(stateDir, 'loop'), { recursive: true });
    await writeTabRecord(stateDir, rec('MAIN1'));
    vi.stubEnv('CLIKCODE_BROWSER_LANE', 'loop');
    await writeTabRecord(stateDir, rec('LOOP1'));
    vi.stubEnv('CLIKCODE_BROWSER_LANE', '');
    const overview = await browsersOverview(stateDir, {
      now,
      tabs: async () => [
        { ...rec('MAIN1'), recorded: true },
        { ...rec('LOOP1'), recorded: true, lane: 'loop' },
      ],
      hostPid: async lane => (lane === 'loop' ? 5 : 4), display: async () => 'headless' as const,
      measure: pid => ({ renderers: pid, bytes: GIB }), ageOf: () => 1000,
      desk: async () => ({ info: undefined, items: [] }), chats: async () => new Map(), notices: async () => [], watchViews: async () => new Map(),
    });
    expect(overview.tabs.map(t => [t.id, t.lane])).toEqual([['MAIN1', 'main'], ['LOOP1', 'loop']]);
    expect(overview.lanes).toMatchObject([{ lane: 'loop', running: true, hostPid: 5, renderers: 5, tabs: 1 }]);
    expect(overview.renderers).toBe(4);
    expect(browsersText(overview, 'how', { now })).toContain('lane loop');
  });
});
