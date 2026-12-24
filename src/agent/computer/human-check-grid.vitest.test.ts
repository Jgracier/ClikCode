/** reCAPTCHA's picture grid as the widget really behaves: a clicked "none left" square takes seconds to get its new picture, and a refused
 * answer is marked by the widget's own error markup. */
import { describe, expect, it } from 'vitest';
import type { Frame, Page } from 'playwright-core';
import { gridRound, type PuzzleLayout } from './human-check-grid.js';
import type { Asks, Hands } from './human-check-hands.js';
import type { GridQuestion, TileQuestion } from './captcha-model.js';

const box = { x: 0, y: 0, width: 400, height: 580 };
type Tile = PuzzleLayout['tiles'][number];

/** A nine-square grid. `swapAfterReads`: how many layout reads a clicked "none left" square stays marked as waiting for its picture.
 * Each picture taken says which square was outlined and which picture it held, so the fake voters can answer by picture. */
function fakeGrid(options: { dynamic: boolean; said?: 'more' | 'wrong'; swapAfterReads?: number; selected?: number[]; selectionUnread?: boolean; squares?: 9 | 16; reloadStuck?: boolean }) {
  const tiles: Tile[] = Array.from({ length: options.squares ?? 9 }, (_, i) => { const row = (options.squares ?? 9) === 16 ? 4 : 3; return { x: 10 + (i % row) * 100, y: 100 + Math.floor(i / row) * 100, width: 100, height: 100, key: `k${i}`, selected: options.selected?.includes(i) ?? false }; });
  const swapping = new Map<number, number>();
  const state = { reads: 0, reloads: 0, cookiesCleared: 0, verifyAt: undefined as undefined | { x: number; y: number }, mouse: { x: 0, y: 0 }, outlined: -1, clicked: [] as number[] };
  const layout = (): PuzzleLayout => {
    state.reads++;
    for (const [index, left] of swapping) {
      if (left <= 1) { swapping.delete(index); tiles[index] = { ...tiles[index]!, key: `${tiles[index]!.key}+`, replacing: false }; }
      else swapping.set(index, left - 1);
    }
    return { instruction: options.dynamic ? 'Select all images with cars Click verify once there are none left' : 'Select all images with cars', target: 'cars', dynamic: options.dynamic, tileSelector: 'td.rc-imageselect-tile', tiles: tiles.map(t => ({ ...t })), verify: { x: 300, y: 520, width: 80, height: 40 }, reload: { x: 20, y: 520, width: 30, height: 30 }, ...(options.said ? { said: options.said } : {}) };
  };
  const click = (): void => {
    const { x, y } = state.mouse;
    if (x >= 20 && x <= 50 && y >= 520 && y <= 550) { state.reloads++; if (!options.reloadStuck) for (let i = 0; i < tiles.length; i++) tiles[i] = { ...tiles[i]!, key: `${tiles[i]!.key}r`, selected: false }; return; }
    const index = tiles.findIndex(t => x >= t.x && x <= t.x + t.width && y >= t.y && y <= t.y + t.height);
    if (index < 0) return;
    state.clicked.push(index);
    if (options.dynamic) { tiles[index] = { ...tiles[index]!, replacing: true }; swapping.set(index, options.swapAfterReads ?? 1); }
    // A grid whose selected look this reader cannot see (hCaptcha's) still changes its picture's key on a click.
    else tiles[index] = options.selectionUnread ? { ...tiles[index]!, key: `${tiles[index]!.key}*` } : { ...tiles[index]!, selected: !tiles[index]!.selected };
  };
  const frame = {
    evaluate: async (script: unknown) => {
      const text = String(script);
      if (text.includes('amzn-grid-cell')) return layout();
      const outline = /\[(\d+)\]; if \(!tile\)/.exec(text);
      if (outline) { state.outlined = Number(outline[1]); return true; }
      return true;
    },
    frameElement: async () => ({ screenshot: async () => Buffer.from(tiles[state.outlined]?.key ?? 'whole') }),
  } as unknown as Frame;
  const page = { context: () => ({ clearCookies: async (filter: { name: string }) => { if (filter.name === '_GRECAPTCHA') state.cookiesCleared++; } }), mouse: { move: async (x: number, y: number) => { state.mouse = { x, y }; }, down: async () => undefined, up: async () => click() } } as unknown as Page;
  return { frame, page, state };
}

const fixedRandom = (): () => number => { let n = 0; return () => { n++; return (n * 0.37 % 1); }; };
/** Voters that see the target in the listed pictures (a picture is a square's key: `k4`, then `k4+` once it is replaced). */
function voters(cars: string[], seen: TileQuestion[] = []): Asks['tile'] {
  return async question => { seen.push(question); return cars.includes(Buffer.from(question.image.data, 'base64').toString()); };
}
const hands = (page: Page, tile: Asks['tile'], lines: string[] = []): Hands => ({ page, random: fixedRandom(), sleep: async () => undefined, asks: { tile } as unknown as Asks, trace: line => lines.push(line) });

describe('a "click until none are left" grid', () => {
  it('waits for every clicked square to get its new picture before asking about it, however slow the swap', async () => {
    // Swaps that take 12 reads (6 s at the real pace): the old fixed 3.5-4.5 s wait asked about squares that had not changed and dropped them.
    const grid = fakeGrid({ dynamic: true, swapAfterReads: 12 });
    const seen: TileQuestion[] = [];
    // Squares 0 and 4 hold cars; so does the picture that replaces square 4; the one after that does not.
    const round = await gridRound(hands(grid.page, voters(['k0', 'k4', 'k4+'], seen)), grid.frame, box);
    expect(round).toMatchObject({ confirm: { x: 300, y: 520 } });
    expect(grid.state.clicked).toEqual([0, 4, 4]);
    // Nine first pictures, the two replacements, then the replacement of the replacement: never a picture still on its way.
    expect(seen.map(q => Buffer.from(q.image.data, 'base64').toString())).toEqual(['k0', 'k1', 'k2', 'k3', 'k4', 'k5', 'k6', 'k7', 'k8', 'k0+', 'k4+', 'k4++']);
  });
});

describe('after the widget said a matching square was left out', () => {
  it('asks the unselected squares again taking one voter\'s yes, and keeps the squares already selected', async () => {
    const grid = fakeGrid({ dynamic: false, said: 'more', selected: [1, 2] });
    const seen: TileQuestion[] = [];
    const round = await gridRound(hands(grid.page, voters(['k7'], seen)), grid.frame, box);
    expect(round).toMatchObject({ confirm: { x: 300 } });
    expect(seen).toHaveLength(7);
    expect(seen.every(q => q.lenient === true)).toBe(true);
    expect(grid.state.clicked).toEqual([7]);
  });

  it('asks for a new challenge instead of pressing Verify on the same refused answer when no voter sees another match', async () => {
    const grid = fakeGrid({ dynamic: false, said: 'more', selected: [1, 2] });
    const lines: string[] = [];
    expect(await gridRound(hands(grid.page, voters([]), lines), grid.frame, box)).toBe('reloaded');
    expect(grid.state.reloads).toBe(1);
    expect(lines.some(line => /asking for a new challenge/.test(line))).toBe(true);
  });

  it('asks the ordinary way on a fresh grid and after "Please try again"', async () => {
    for (const said of [undefined, 'wrong'] as const) {
      const grid = fakeGrid({ dynamic: false, ...(said ? { said } : {}) });
      const seen: TileQuestion[] = [];
      expect(await gridRound(hands(grid.page, voters([], seen)), grid.frame, box)).toMatchObject({ confirm: { x: 300 } });
      expect(seen.some(q => q.lenient)).toBe(false);
      expect(grid.state.reloads).toBe(0);
    }
  });
});

describe('a run that ends on the sixteen-square grid', () => {
  it('is typed sixteen-only on its grid route', async () => {
    const { RouteTracker } = await import('./captcha-routes.js');
    const { SIXTEEN_ONLY } = await import('./human-check.js');
    const routes = new RouteTracker();
    routes.begin('grid');
    expect(routes.finish(false, SIXTEEN_ONLY, undefined, false)).toMatchObject([{ route: 'grid', outcome: 'failed', reason: 'sixteen-only' }]);
  });
});

describe('a new challenge that does not come', () => {
  it('is pressed twice, then said in the trace and counted as refresh-stuck', async () => {
    const grid = fakeGrid({ dynamic: false, squares: 16, reloadStuck: true });
    const lines: string[] = [];
    expect(await gridRound(hands(grid.page, voters([]), lines), grid.frame, box, { refreshed: 0 })).toBe('swapped');
    expect(grid.state.reloads).toBe(2);
    expect(lines.some(line => /did not come/.test(line))).toBe(true);
    const { stepOf } = await import('./captcha-log.js');
    expect(stepOf(lines.find(line => /did not come/.test(line))!)).toBe('refresh-stuck');
    expect(stepOf('reCAPTCHA: its memory of this browser (the _GRECAPTCHA cookie) cleared for a fresh judgement')).toBe('fresh-cookie');
  });
});

describe('a grid that keeps its squares', () => {
  it('clicks each match once, even when it cannot read the selected look and the pictures change', async () => {
    const grid = fakeGrid({ dynamic: false, selectionUnread: true });
    expect(await gridRound(hands(grid.page, voters(['k6', 'k7', 'k6*', 'k7*'])), grid.frame, box)).toMatchObject({ confirm: { x: 300 } });
    expect(grid.state.clicked).toEqual([6, 7]);
  });
});

describe('a sixteen-square grid', () => {
  it('is swapped for another challenge without a single ask, up to the swap limit, then the run ends typed', async () => {
    const grid = fakeGrid({ dynamic: false, squares: 16 });
    const seen: TileQuestion[] = [];
    const swaps = { refreshed: 0 };
    const lines: string[] = [];
    expect(await gridRound(hands(grid.page, voters(['k5'], seen), lines), grid.frame, box, swaps)).toBe('swapped');
    expect(seen).toHaveLength(0);
    expect(grid.state.reloads).toBe(1);
    expect(grid.state.cookiesCleared).toBe(1);
    expect(lines.some(line => /fresh judgement/.test(line))).toBe(true);
    expect(lines.at(-1)).toMatch(/another challenge \(swap 1 of 3\)/);
    swaps.refreshed = 3;
    expect(await gridRound(hands(grid.page, voters(['k5'], seen)), grid.frame, box, swaps)).toBe('sixteen-only');
    expect(seen).toHaveLength(0);
    expect(grid.state.reloads).toBe(1);
  });

  it('is read whole, numbered, in one ask when the voters can: the named squares are clicked and nothing is swapped', async () => {
    const grid = fakeGrid({ dynamic: false, squares: 16 });
    const tiles: TileQuestion[] = [];
    const wholes: GridQuestion[] = [];
    const lines: string[] = [];
    const asks = { tile: voters([], tiles), grid: async (q: GridQuestion) => { wholes.push(q); return [2, 3, 7]; } } as unknown as Asks;
    const round = await gridRound({ page: grid.page, random: fixedRandom(), sleep: async () => undefined, asks, trace: line => lines.push(line) }, grid.frame, box, { refreshed: 0 });
    expect(round).toMatchObject({ confirm: { x: 300 } });
    expect(wholes).toHaveLength(1);
    expect(wholes[0]).toMatchObject({ size: 4, target: 'cars', instruction: 'Select all images with cars' });
    expect(Buffer.from(wholes[0]!.image.data, 'base64').toString()).toBe('whole');
    // 1-based in the answer, 0-based on the page.
    expect(grid.state.clicked).toEqual([1, 2, 6]);
    expect(tiles).toHaveLength(0);
    expect(grid.state.reloads).toBe(0);
    expect(lines.some(line => /whole grid read at once, squares \[2,3,7\]/.test(line))).toBe(true);
  });

  it('falls back to a swapped challenge when no two voters answered for the whole grid', async () => {
    const grid = fakeGrid({ dynamic: false, squares: 16 });
    const asks = { tile: voters([]), grid: async () => undefined } as unknown as Asks;
    expect(await gridRound({ page: grid.page, random: fixedRandom(), sleep: async () => undefined, asks }, grid.frame, box, { refreshed: 0 })).toBe('swapped');
    expect(grid.state.clicked).toEqual([]);
  });

  it('leaves the nine-square grid to be answered', async () => {
    const grid = fakeGrid({ dynamic: false });
    const seen: TileQuestion[] = [];
    expect(await gridRound(hands(grid.page, voters([], seen)), grid.frame, box, { refreshed: 0 })).toMatchObject({ confirm: { x: 300 } });
    expect(seen).toHaveLength(9);
  });
});
