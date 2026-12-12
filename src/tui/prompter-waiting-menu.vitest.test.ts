/** The command menu opened while a turn runs: Enter and Right apply the selected row. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TerminalHarnessPrompter } from './prompter.js';

const realTty = process.stdout.isTTY;
const realWrite = process.stdout.write.bind(process.stdout);
beforeEach(() => {
  Object.assign(process.stdout, { isTTY: true, columns: 100, rows: 40 });
  process.stdout.write = ((_chunk: unknown, ...rest: unknown[]) => {
    for (const arg of rest) if (typeof arg === 'function') (arg as () => void)();
    return true;
  }) as typeof process.stdout.write;
});
afterEach(() => { Object.assign(process.stdout, { isTTY: realTty }); process.stdout.write = realWrite; });

describe('the command menu during a turn', () => {
  it.each(['\r', '\u001b[C'])('applies the selected model command with %j without stopping the turn', async (apply) => {
    const rl = new TerminalHarnessPrompter();
    (rl as unknown as { currentSession: unknown }).currentSession = { id: 's', workspace: '/w', messages: [], route: 'gateway' };
    rl.paletteCommands = [
      { label: '/effort', value: '/effort', detail: 'choose effort' },
      { label: '/model', value: '/model', detail: 'choose a model' },
    ] as never;
    const command = vi.fn(async () => ({ disposition: 'command', commandOutcome: 'applied' }) as never);
    const cancel = vi.fn();
    rl.startWaiting('thinking', cancel, async () => ({ disposition: 'queued' }) as never, command, vi.fn());
    const key = (k: string): void => (rl as unknown as { onWaitingKey(k: string): void }).onWaitingKey(k);
    try {
      key('\u001b[C');
      expect(rl.composer.text).toBe('/');
      key('\u001b[B');
      // A lone arrow is held a moment to tell a key from a swipe (swipe-arrows.ts), then delivered as a key.
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(rl.waitingPaletteSelected).toBe(1);
      // The arrow chose a row; it did not move the draft's cursor or scroll away.
      expect(rl.composer.text).toBe('/');
      key(apply);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(command).toHaveBeenCalledWith('/model');
      expect(rl.waitingPaletteSelected).toBe(0);
      expect(cancel).not.toHaveBeenCalled();
    } finally { rl.close(); }
  });

  it('Right applies the selected model argument rather than resetting it to the first', async () => {
    const rl = new TerminalHarnessPrompter();
    rl.paletteCommands = [{ label: '/model', value: '/model', argValues: () => [{ value: 'alpha' }, { value: 'beta' }] }];
    const command = vi.fn(async () => ({ disposition: 'command', commandOutcome: 'applied' }) as never);
    rl.startWaiting('thinking', vi.fn(), async () => ({ disposition: 'queued' }) as never, command, vi.fn());
    const key = (k: string): void => (rl as unknown as { onWaitingKey(k: string): void }).onWaitingKey(k);
    try {
      rl.composer.set('/model ');
      key('\u001b[B');
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(rl.waitingPaletteSelected).toBe(1);
      key('\u001b[C');
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(command).toHaveBeenCalledWith('/model beta');
      expect(rl.composer.text).toBe('');
    } finally { rl.close(); }
  });
});
