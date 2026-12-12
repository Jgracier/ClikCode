import { describe, expect, it, vi } from 'vitest';

let pressKey: (key: string) => void = () => {};
vi.mock('./input-decoder.js', () => ({
  takeTerminalKeys: (onKey: (key: string) => void) => { pressKey = onKey; return () => {}; },
}));

const { nextInlineChoice, runOptionPicker } = await import('./option-picker.js');

const two = [{ value: 'auto' }, { value: 'never' }];
const three = [{ value: 'ask' }, { value: 'bypass' }, { value: 'auto' }];

it('sizes a discovered list from its current rows without moving the selected machine', async () => {
  const paint = vi.fn();
  let rows = [{ label: 'This machine', value: 'local', group: 'Here' }];
  let landed!: () => void;
  const refresh = new Promise<void>((resolve) => { landed = resolve; });
  const picked = runOptionPicker({ paint, clearFrame: () => {}, setSelecting: () => {}, select: async () => undefined }, 'Machines', rows, undefined, {
    refreshedOptions: () => rows, refresh,
  });
  expect(paint.mock.lastCall?.[5]).toMatchObject({ capacity: 4 });
  rows = [...rows, ...['devbox', 'imac', 'macbook'].map((value) => ({ label: value, value, group: 'Tailnet' }))];
  landed();
  await refresh;
  expect(paint.mock.lastCall?.[1]).toHaveLength(4);
  expect(paint.mock.lastCall?.[5]).toMatchObject({ capacity: 8 });
  expect(paint.mock.lastCall?.[2]).toBe(0);
  pressKey('\r');
  await expect(picked).resolves.toBe('local');
});

describe('switching a setting in place', () => {
  it('flips between two', () => {
    expect(nextInlineChoice(two, 'auto').value).toBe('never');
    expect(nextInlineChoice(two, 'never').value).toBe('auto');
  });

  it('cycles through a few, wrapping', () => {
    expect(nextInlineChoice(three, 'ask').value).toBe('bypass');
    expect(nextInlineChoice(three, 'auto').value).toBe('ask');
  });

  it('moves a value that is no longer offered to the first choice', () => {
    expect(nextInlineChoice(three, 'xhigh').value).toBe('ask');
  });
});

describe('a row action that fails', () => {
  const host = {
    paint: () => {}, clearFrame: () => {}, setSelecting: () => {},
    // The delete confirmation, answered "yes".
    select: async () => true as never,
  };
  const row = { label: 'Work', value: 'acct', deleteAction: { label: 'Disconnect', value: 'disconnect' } };

  it('closes the list and reaches its caller instead of looking like nothing happened', async () => {
    const picked = runOptionPicker(host, 'Accounts', [row], async () => { throw new Error('copilot exited 1'); });
    pressKey('\u001b[3~');
    await expect(picked).rejects.toThrow('copilot exited 1');
  });

  it('closes the list when the action succeeds', async () => {
    const done: string[] = [];
    const picked = runOptionPicker(host, 'Accounts', [row], async (value, action) => { done.push(`${value}:${action}`); });
    pressKey('\u001b[3~');
    await expect(picked).resolves.toBeUndefined();
    expect(done).toEqual(['acct:disconnect']);
  });
});

describe('Del from a keyboard without forward Delete', () => {
  const row = { label: 'Grok Build 2', value: 'acct', deleteAction: { label: 'Disconnect', value: 'disconnect' } };

  it('asks to delete on Backspace when nothing is typed (the Mac and iPhone "delete" key)', async () => {
    const asked: string[] = [];
    const host = { paint: () => {}, clearFrame: () => {}, setSelecting: () => {}, select: async (title: string) => { asked.push(title); return true as never; } };
    const done: string[] = [];
    const picked = runOptionPicker(host, 'Accounts', [row], async (value, action) => { done.push(`${value}:${action}`); });
    pressKey('\u007f');
    await expect(picked).resolves.toBeUndefined();
    expect(asked).toEqual(['Disconnect Grok Build 2?']);
    expect(done).toEqual(['acct:disconnect']);
  });

  it('still shortens a typed filter with Backspace instead of asking', async () => {
    const asked: string[] = [];
    const host = { paint: () => {}, clearFrame: () => {}, setSelecting: () => {}, select: async (title: string) => { asked.push(title); return true as never; } };
    const picked = runOptionPicker(host, 'Accounts', [row]);
    pressKey('G');
    pressKey('\u007f');
    expect(asked).toEqual([]);
    pressKey('\r');
    await expect(picked).resolves.toBe('acct');
  });
});

describe('Ctrl+L in a list', () => {
  it('has the whole screen drawn again, the list still open', async () => {
    const calls: string[] = [];
    const host = {
      paint: () => { calls.push('paint'); }, clearFrame: () => {}, setSelecting: () => {},
      repair: () => { calls.push('repair'); }, select: async () => undefined as never,
    };
    const picked = runOptionPicker(host, 'Effort', [{ label: 'Low', value: 'low' }, { label: 'High', value: 'high' }]);
    calls.length = 0;
    pressKey('\u000c');
    expect(calls).toEqual(['repair', 'paint']);
    pressKey('\r');
    await expect(picked).resolves.toBe('low');
  });
});

describe('opening on a named row', () => {
  const host = { paint: vi.fn(), clearFrame: () => {}, setSelecting: () => {}, select: async () => undefined };

  it('finds an object value rebuilt with the same fields, and not one that differs', async () => {
    const rows = [{ label: 'A', value: { id: 'a', kind: 'x' } }, { label: 'B', value: { id: 'b', kind: 'x' } }];
    const picked = runOptionPicker(host, 'Rows', rows, undefined, { startAt: { id: 'b', kind: 'x' } });
    pressKey('\r');
    await expect(picked).resolves.toEqual({ id: 'b', kind: 'x' });
    const other = runOptionPicker(host, 'Rows', rows, undefined, { startAt: { id: 'b', kind: 'y' } });
    pressKey('\r');
    await expect(other).resolves.toEqual({ id: 'a', kind: 'x' });
  });
});

describe('a picker call that fails says so', () => {
  const frames: { rows: { label: string }[]; hint?: string }[] = [];
  const host = {
    paint: (_c: string, rows: readonly { label: string }[], _s: number, _p: string, _k: number, o?: { hint?: string }) => { frames.push({ rows: [...rows], hint: o?.hint }); },
    clearFrame: () => {}, setSelecting: () => {}, select: async () => undefined as never,
  };

  it('a search that rejects clears the old rows and tells the person, instead of showing them as the results', async () => {
    vi.useFakeTimers();
    frames.length = 0;
    const picked = runOptionPicker(host, 'Models', [{ label: 'old model', value: 'a' }, { label: 'other', value: 'b' }], undefined, {
      onFilter: async () => { throw new Error('offline'); },
    } as never);
    pressKey('x');
    await vi.advanceTimersByTimeAsync(300);
    const last = frames.at(-1)!;
    expect(last.rows).toEqual([]);
    expect(last.hint).toMatch(/Search failed/);
    pressKey('\u001b');
    await picked;
    vi.useRealTimers();
  });

  it('a setting that will not apply goes back to what is in effect and says it could not change', async () => {
    frames.length = 0;
    const inline = { current: 'ask', choices: [{ value: 'ask', label: 'ask' }, { value: 'auto', label: 'auto' }], apply: async () => { throw new Error('refused'); } };
    const picked = runOptionPicker(host, 'Settings', [{ label: 'Permissions', value: 'p', inline }] as never);
    pressKey('\r');
    await new Promise((r) => setTimeout(r, 20));
    pressKey('\u001b');
    await picked;
    expect(frames.some((f) => /Could not change Permissions/.test(f.hint ?? ''))).toBe(true);
  });
});
