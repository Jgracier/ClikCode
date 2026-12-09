/** A terminal that covers its top rows (the phone: status bar, Dynamic Island, tabs): the conversation is drawn under them, all the
 * way up, and scrolling back brings its first line to rest below them. */
import { stdin } from 'node:process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { boardCapacity } from './conversation-board.js';
import { KEEP_STDIN_FLOWING, TerminalInputDecoder } from './input-decoder.js';
import { paletteDisplayRows, type PaletteWindow } from './command-palette.js';
import { anchorScreen, askCoveredTop, newScreenState, screenRows, asksCoveredTop, coveredTopKnown, noteProbeReply, terminalFacts, uncoveredRows } from './probe.js';
import { TerminalHarnessPrompter } from './prompter.js';
import { terminalModes } from './restore.js';

const realTty = process.stdout.isTTY;
const realInTty = stdin.isTTY;
const realWrite = process.stdout.write.bind(process.stdout);
const session = { id: 's', route: 'local', accountId: null, provider: null, model: null, createdAt: '', updatedAt: '', status: 'active', messages: [] } as never;

describe('a terminal that covers its top rows', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    Object.assign(process.stdout, { isTTY: true, columns: 100, rows: 30 });
    Object.assign(stdin, { isTTY: true, setRawMode: () => stdin });
    process.stdout.write = ((_chunk: unknown, ...rest: unknown[]) => {
      for (const arg of rest) if (typeof arg === 'function') (arg as () => void)();
      return true;
    }) as typeof process.stdout.write;
    stdin.on('data', KEEP_STDIN_FLOWING);
    terminalFacts.coveredTopRows = 0;
  });
  afterEach(() => {
    terminalFacts.coveredTopRows = 0;
    vi.useRealTimers();
    stdin.off('data', KEEP_STDIN_FLOWING); stdin.pause();
    Object.assign(process.stdout, { isTTY: realTty });
    Object.assign(stdin, { isTTY: realInTty });
    process.stdout.write = realWrite;
  });

  function conversation(rows: number): TerminalHarnessPrompter {
    const rl = new TerminalHarnessPrompter();
    rl.render(session);
    for (let n = 0; n < rows; n += 1) rl.alternateTranscript.push(`row ${n}`);
    rl.flushPaint();
    return rl;
  }
  const first = (rl: TerminalHarnessPrompter): number => rl.alternatePrevious.findIndex((row) => row.includes('row 0'));

  it('its answer is the terminal talking, never a key; only the phone page is asked', () => {
    expect(noteProbeReply('\u001b]7701;4\u001b\\')).toBe(true);
    expect(terminalFacts.coveredTopRows).toBe(4);
    expect(noteProbeReply('\u001b]7701;6\u0007')).toBe(true);
    expect(terminalFacts.coveredTopRows).toBe(6);
    expect(noteProbeReply('\u001b]11;rgb:0000/0000/0000\u001b\\')).toBe(false);
    const keys: string[] = [];
    const decoder = new TerminalInputDecoder();
    for (const key of decoder.push('a\u001b]7701;3\u001b\\b')) keys.push(key);
    expect(keys).toEqual(['a', '\u001b]7701;3\u001b\\', 'b']); // one whole token for the listener to take, which it does (above)
    expect(asksCoveredTop({ CLIKDEPLOY_CLIENT: 'mobile' })).toBe(true);
    expect(asksCoveredTop({})).toBe(false);
  });

  it('the screen declares its anchor to the phone page (OSC 7703): the history is anchored at the top, said once, and again when the page asks', () => {
    const written: string[] = [];
    process.stdout.write = ((chunk: unknown, ...rest: unknown[]) => {
      written.push(String(chunk));
      for (const arg of rest) if (typeof arg === 'function') (arg as () => void)();
      return true;
    }) as typeof process.stdout.write;
    const screen = newScreenState();
    const real = process.env.CLIKDEPLOY_CLIENT;
    process.env.CLIKDEPLOY_CLIENT = 'mobile';
    const raw = terminalModes.rawMode;
    terminalModes.rawMode = true;
    try {
      const anchors = () => written.filter((w) => w.startsWith('\u001b]7703;'));
      anchorScreen(screen, false); // the default: nothing to say
      expect(anchors()).toEqual([]);
      anchorScreen(screen, true);
      anchorScreen(screen, true); // not twice
      expect(anchors()).toEqual(['\u001b]7703;top\u001b\\']);
      askCoveredTop(screen); // a page that was reset forgot it
      expect(anchors()).toEqual(['\u001b]7703;top\u001b\\', '\u001b]7703;top\u001b\\']);
      anchorScreen(screen, false);
      expect(anchors().at(-1)).toBe('\u001b]7703;bottom\u001b\\');
      askCoveredTop(screen);
      expect(anchors()).toHaveLength(3); // the default is never repeated
    } finally {
      terminalModes.rawMode = raw;
      if (real === undefined) delete process.env.CLIKDEPLOY_CLIENT;
      else process.env.CLIKDEPLOY_CLIENT = real;
      anchorScreen(screen, false);
    }
  });

  it('after a bottom anchor timed out the page is still on top: asking again says bottom, not top', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const written: string[] = [];
    const realWrite = process.stdout.write;
    process.stdout.write = ((chunk: unknown) => { written.push(String(chunk)); return true; }) as typeof process.stdout.write;
    const real = process.env.CLIKDEPLOY_CLIENT;
    process.env.CLIKDEPLOY_CLIENT = 'mobile';
    const raw = terminalModes.rawMode;
    terminalModes.rawMode = true;
    const screen = newScreenState();
    try {
      anchorScreen(screen, true);
      noteProbeReply('\u001b]7701;0\u001b\\'); // the page took top
      const back = anchorScreen(screen, false, 10);
      vi.advanceTimersByTime(20); // never answered
      void back;
      expect(screen.anchor).toMatchObject({ requested: 'bottom', confirmed: 'top', timeouts: 1 });
      written.length = 0;
      askCoveredTop(screen);
      expect(written.filter((w) => w.startsWith('\u001b]7703;'))).toEqual(['\u001b]7703;bottom\u001b\\']);
      noteProbeReply('\u001b]7701;0\u001b\\');
      expect(screen.anchor.confirmed).toBe('bottom');
    } finally {
      process.stdout.write = realWrite;
      terminalModes.rawMode = raw;
      if (real === undefined) delete process.env.CLIKDEPLOY_CLIENT; else process.env.CLIKDEPLOY_CLIENT = real;
      vi.useRealTimers();
    }
  });

  it('anywhere but its very start the conversation runs all the way up: the covered rows are drawn, not left empty', () => {
    terminalFacts.coveredTopRows = 4;
    const rl = conversation(120);
    try {
      rl.scrollTranscript(10);
      rl.flushPaint();
      expect(rl.alternatePrevious.slice(0, 4).every((row) => /^row \d+/.test(row))).toBe(true);
    } finally { rl.close(); }
  });

  it('a phone keyboard covering more rows (its page reports the rows above its view) moves nothing in a chat at its live edge', () => {
    // ClikDeploy's page keeps ClikCode's whole height while the keyboard is up and reports the rows hidden above the view as covered,
    // instead of resizing: the repaint that answer causes must leave the conversation and the composer exactly where they were.
    terminalFacts.coveredTopRows = 4;
    for (const rows of [120, 6]) {
      const rl = conversation(rows);
      try {
        rl.paintCurrent();
        rl.flushPaint();
        const before = [...rl.alternatePrevious];
        expect(before.some((row) => /^row \d+/.test(row))).toBe(true);
        terminalFacts.coveredTopRows = 23;
        rl.paintCurrent();
        rl.flushPaint();
        expect(rl.alternatePrevious).toEqual(before);
        terminalFacts.coveredTopRows = 4;
        rl.paintCurrent();
        rl.flushPaint();
        expect(rl.alternatePrevious).toEqual(before);
      } finally { rl.close(); }
    }
  });

  it('scrolled all the way back, the first line rests just below the covered rows', () => {
    terminalFacts.coveredTopRows = 4;
    const rl = conversation(120);
    try {
      rl.scrollTranscript(100_000);
      rl.flushPaint();
      expect(first(rl)).toBe(4);
      expect(rl.alternatePrevious.slice(0, 4).every((row) => row.trim() === '')).toBe(true);
      // And no further: another swipe back does not move it.
      expect(rl.scrollTranscript(10)).toBe(false);
    } finally { rl.close(); }
  });

  it('a terminal that covers nothing is as it was: the first line reaches the top row', () => {
    const rl = conversation(120);
    try {
      rl.scrollTranscript(100_000);
      rl.flushPaint();
      expect(first(rl)).toBe(0);
    } finally { rl.close(); }
  });

  it('a conversation that just fits can still bring its first line down from under the cover', () => {
    terminalFacts.coveredTopRows = 4;
    const rl = conversation(0);
    try {
      const above = rl.alternateAbove;
      for (let n = 0; n < above - 1; n += 1) rl.alternateTranscript.push(`row ${n}`); // fills the view but for one row: its top is under the cover
      rl.flushPaint();
      expect(first(rl)).toBeLessThan(4);
      rl.scrollTranscript(100_000);
      rl.flushPaint();
      expect(first(rl)).toBe(4);
    } finally { rl.close(); }
  });

  it('everything but the conversation is laid out in the rows left: the chat history, a list, the composer\'s block', () => {
    terminalFacts.coveredTopRows = 4;
    expect(uncoveredRows(30)).toBe(26);
    expect(boardCapacity(uncoveredRows(30))).toBe(boardCapacity(30) - 4);
    terminalFacts.coveredTopRows = 0;
    expect(uncoveredRows(30)).toBe(30);
  });

  it('the chat history is a screen of its own: the rows it leaves at the top are empty, not the end of the last conversation', () => {
    terminalFacts.coveredTopRows = 4;
    const rl = conversation(120);
    try {
      rl.scrollTranscript(10);
      rl.flushPaint();
      expect(rl.alternatePrevious.some((row) => /^row \d+/.test(row))).toBe(true);
      rl.surface = 'history';
      rl.paintCurrent();
      expect(rl.alternatePrevious.some((row) => /^row \d+/.test(row))).toBe(false);
      expect(rl.alternatePrevious.slice(0, 4).every((row) => row.trim() === '')).toBe(true);
    } finally { rl.close(); }
  });

  it('the chat history draws no context gauge: it belongs to the chat that was open, and the history is outside any chat', () => {
    terminalFacts.coveredTopRows = 4;
    const rl = conversation(30);
    try {
      rl.setContextGauge('41k/100k');
      rl.flushPaint();
      expect(rl.alternatePrevious.some((row) => row.includes('41k/100k'))).toBe(true);
      rl.surface = 'history';
      rl.paintCurrent();
      expect(rl.alternatePrevious.some((row) => row.includes('41k/100k'))).toBe(false);
    } finally { rl.close(); }
  });

  it('the chat history is pinned to the top: its first row is on the same screen row at every screen height, however few chats it lists', () => {
    terminalFacts.coveredTopRows = 4;
    const firstRow = (screenRows: number): number => {
      Object.assign(process.stdout, { rows: screenRows });
      const rl = conversation(3);
      try {
        rl.surface = 'history';
        const host = rl.pickerHost();
        host.paint('', [{ label: 'alpha chat', detail: '', value: '' }, { label: 'beta chat', detail: '', value: '' }], 0, '› ', 0,
          { capacity: () => 10, headings: true, hideChatTitle: true, hint: 'hint' } as never);
        rl.flushPaint();
        return rl.alternatePrevious.findIndex((row) => row.includes('alpha chat'));
      } finally { rl.close(); }
    };
    const tall = firstRow(60);
    const short = firstRow(30);
    expect(tall).toBeGreaterThanOrEqual(4);
    expect(short).toBe(tall);
  });

  it('a list that changes height keeps its content where it is: the window moves only as far as the selection needs', () => {
    const items = Array.from({ length: 80 }, (_, i) => ({ label: `chat ${i}`, detail: '', value: '' }));
    const firstOf = (selected: number, capacity: number, hold: PaletteWindow): number => {
      const rows = paletteDisplayRows(items as never, selected, capacity, hold);
      const first = rows.find((row) => 'index' in row);
      return first && 'index' in first ? first.index : -1;
    };
    const hold: PaletteWindow = { key: '', start: 0 };
    expect(firstOf(30, 48, hold)).toBe(6); // a list opens centred on its selection
    expect(firstOf(30, 26, hold)).toBe(6); // the keyboard comes up: the same rows, fewer of them
    expect(firstOf(30, 48, hold)).toBe(6); // and goes down: the same again
    expect(firstOf(40, 26, hold)).toBe(15); // the selection leaves the window: it moves just far enough
    expect(firstOf(10, 26, hold)).toBe(10);
  });

  it('the first frame on the phone waits for its answer, briefly: never drawn twice, never held for long', async () => {
    vi.useRealTimers();
    const env = process.env.CLIKDEPLOY_CLIENT;
    process.env.CLIKDEPLOY_CLIENT = 'mobile';
    try {
      const started = Date.now();
      const waiting = coveredTopKnown(1000);
      setTimeout(() => noteProbeReply('\u001b]7701;5\u001b\\'), 20);
      await waiting;
      expect(Date.now() - started).toBeLessThan(500);
      expect(terminalFacts.coveredTopRows).toBe(5);
      const silent = Date.now();
      await coveredTopKnown(60); // a terminal that never answers costs at most the bound
      expect(Date.now() - silent).toBeLessThan(400);
    } finally {
      if (env === undefined) delete process.env.CLIKDEPLOY_CLIENT; else process.env.CLIKDEPLOY_CLIENT = env;
    }
  });
});

describe('the screen height default', () => {
  it('is one number for every layout: the announced rows, at least five, 30 while the pty reports none', () => {
    const rows = process.stdout.rows;
    try {
      Object.assign(process.stdout, { rows: 0 });
      expect(screenRows()).toBe(30);
      Object.assign(process.stdout, { rows: 3 });
      expect(screenRows()).toBe(5);
      Object.assign(process.stdout, { rows: 41 });
      expect(screenRows()).toBe(41);
    } finally { Object.assign(process.stdout, { rows }); }
  });
});
