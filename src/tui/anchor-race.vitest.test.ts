/** The anchor change on the phone page: the screen is not redrawn between the page's answer and the surface changing, a wait that
 * times out is counted, and the surface comes back even when the board throws. */
import { stdin } from 'node:process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { anchorInFlight, anchorScreen, newScreenState, noteProbeReply, onCoveredTopChange, terminalFacts } from './probe.js';
import { terminalModes } from './restore.js';
import { TerminalHarnessPrompter } from './prompter.js';

const lifecycleCalls = vi.hoisted(() => [] as Array<[string, unknown]>);
vi.mock('../runtime/lifecycle-log.js', async (original) => ({
  ...(await original<typeof import('../runtime/lifecycle-log.js')>()),
  lifecycle: (event: string, fields?: unknown) => { lifecycleCalls.push([event, fields]); },
}));
const boardRun = vi.hoisted(() => ({ fn: async (): Promise<unknown> => undefined }));
vi.mock('./conversation-board.js', async (original) => ({
  ...(await original<typeof import('./conversation-board.js')>()),
  runConversationBoard: () => boardRun.fn(),
}));

const realTty = process.stdout.isTTY;
const realWrite = process.stdout.write.bind(process.stdout);
const realClient = process.env.CLIKDEPLOY_CLIENT;
const raw = terminalModes.rawMode;
let screen = newScreenState();

describe('anchor change', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    Object.assign(process.stdout, { isTTY: true, columns: 100, rows: 30 });
    process.stdout.write = ((_c: unknown, ...rest: unknown[]) => { for (const a of rest) if (typeof a === 'function') (a as () => void)(); return true; }) as typeof process.stdout.write;
    process.env.CLIKDEPLOY_CLIENT = 'mobile';
    terminalModes.rawMode = true;
    terminalFacts.coveredTopRows = 0;
    lifecycleCalls.length = 0;
    screen = newScreenState();
  });
  afterEach(async () => {
    const back = anchorScreen(screen, false);
    if (back) { vi.advanceTimersByTime(300); await back; }
    process.stdout.write = realWrite;
    Object.assign(process.stdout, { isTTY: realTty });
    terminalModes.rawMode = raw;
    if (realClient === undefined) delete process.env.CLIKDEPLOY_CLIENT; else process.env.CLIKDEPLOY_CLIENT = realClient;
    vi.useRealTimers();
  });

  it('is in flight while the change listeners run for the answer, and over once the waiter is released', async () => {
    const seen: boolean[] = [];
    const off = onCoveredTopChange(() => seen.push(anchorInFlight(screen)));
    const wait = anchorScreen(screen, true);
    expect(anchorInFlight(screen)).toBe(true);
    noteProbeReply('\u001b]7701;9\u001b\\');
    expect(seen).toEqual([true]); // the redraw listener would have skipped
    await wait;
    expect(anchorInFlight(screen)).toBe(false);
    off();
  });

  it('a page that never answers is counted and logged, and the flag clears', async () => {
    const wait = anchorScreen(screen, true, 50);
    vi.advanceTimersByTime(60);
    await wait;
    expect(anchorInFlight(screen)).toBe(false);
    expect(lifecycleCalls.some(([event]) => event === 'anchor.timeout')).toBe(true);
  });

  it('the surface returns to the conversation when the board throws', async () => {
    delete process.env.CLIKDEPLOY_CLIENT; // not a phone page: no wait, the change is synchronous
    const rl = new TerminalHarnessPrompter();
    boardRun.fn = async () => { throw new Error('board failed'); };
    try {
      await expect(rl.board({} as never)).rejects.toThrow('board failed');
      expect(rl.surface).toBe('conversation');
    } finally { rl.close(); }
  });

  it('one holder\'s release does not clear another\'s hold', () => {
    const rl = new TerminalHarnessPrompter();
    try {
      rl.holdPaints('follow');
      rl.holdPaints('leave');
      rl.dropPaintHold('leave');
      expect(rl.paintsHeld).toBe(true);
    } finally { rl.close(); }
  });
});
