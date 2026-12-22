import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { askForHelp, CONTROL_IDLE_MS, giveBack, heldTabs, holdControl, HELP_MS, readTabState, reclaimIfAbandoned, releasedNote, takeControl, takeFinishedResumes, takeReleased, tidyTabStates, userHolds } from './tab-control.js';

let dir = '';
beforeEach(() => { dir = mkdtempSync(path.join(tmpdir(), 'clikcode-control-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

it('the user takes a tab, the agent is held off it, and the give-back is told to the agent once', async () => {
  await takeControl(dir, 'T1', 'phone', 'https://a.test/one', 1_000);
  expect(userHolds(await readTabState(dir, 'T1'), 2_000)).toBe(true);
  expect([...await heldTabs(dir, 2_000)]).toEqual(['T1']);
  await giveBack(dir, 'T1', 'given-back', 'https://a.test/two', 61_000);
  expect(userHolds(await readTabState(dir, 'T1'), 62_000)).toBe(false);
  const told = await takeReleased(dir, 'T1');
  expect(told).toMatchObject({ why: 'given-back', heldMs: 60_000 });
  expect(releasedNote(told!)).toContain('took over this tab for 60 s, then gave it back');
  expect(releasedNote(told!)).toContain('was https://a.test/one and is now https://a.test/two');
  expect(await takeReleased(dir, 'T1')).toBeUndefined();
  expect(await readTabState(dir, 'T1')).toBeUndefined();
});

it('a viewer that goes away loses the tab, and the agent is told so', async () => {
  await takeControl(dir, 'T1', 'laptop', undefined, 0);
  await holdControl(dir, 'T1', 10_000);
  expect((await readTabState(dir, 'T1'))?.control?.beat).toBe(0);
  await holdControl(dir, 'T1', 30_000);
  expect((await readTabState(dir, 'T1'))?.control?.beat).toBe(30_000);
  expect(await reclaimIfAbandoned(dir, 'T1', 'https://a.test/', 30_000 + CONTROL_IDLE_MS - 1)).toBeUndefined();
  await reclaimIfAbandoned(dir, 'T1', 'https://a.test/', 30_000 + CONTROL_IDLE_MS);
  expect(releasedNote((await takeReleased(dir, 'T1'))!)).toContain('went away without giving it back');
});

it('asking for help keeps the tab open without waiting, and the resume name is handed back once the user is done', async () => {
  await askForHelp(dir, { targetId: 'T1', label: 'Acme', kind: 'captcha', note: 'solve it', url: 'https://acme.test/x?secret=1', resume: 'acme-key' }, 1_000);
  expect((await readTabState(dir, 'T1'))?.help).toMatchObject({ label: 'Acme', kind: 'captcha', host: 'acme.test', since: 1_000 });
  expect(JSON.stringify(await readTabState(dir, 'T1'))).not.toContain('secret=1');
  expect([...await heldTabs(dir, 2_000)]).toEqual(['T1']);
  expect([...await heldTabs(dir, 1_000 + HELP_MS)]).toEqual([]);
  await takeControl(dir, 'T1', 'phone', undefined, 3_000);
  await giveBack(dir, 'T1', 'given-back', undefined, 4_000);
  expect(await takeFinishedResumes(dir)).toEqual(['acme-key']);
  expect(await takeFinishedResumes(dir)).toEqual([]);
});

it('forgets the state of a tab that is gone', async () => {
  await askForHelp(dir, { targetId: 'T1', label: 'A' }, 0);
  await askForHelp(dir, { targetId: 'T2', label: 'B' }, 0);
  await tidyTabStates(dir, new Set(['T2']), 10);
  expect((await readTabState(dir, 'T1'))).toBeUndefined();
  expect((await readTabState(dir, 'T2'))?.help?.label).toBe('B');
});

it('tells a watcher when a tab\'s state is written, until it stops watching', async () => {
  const { watchTabStates } = await import('./tab-control.js');
  let seen = 0;
  const stop = watchTabStates(dir, () => { seen++; });
  await takeControl(dir, 'T1', 'phone', undefined, 1_000);
  for (let i = 0; i < 50 && !seen; i++) await new Promise(resolve => setTimeout(resolve, 20));
  expect(seen).toBeGreaterThan(0);
  stop();
  const before = seen;
  await giveBack(dir, 'T1', 'given-back', undefined, 2_000);
  await new Promise(resolve => setTimeout(resolve, 100));
  expect(seen).toBe(before);
});
