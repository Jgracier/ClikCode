import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TerminalHarnessPrompter } from '../prompter.js';

const realTty = process.stdout.isTTY;
describe('holding paints back', () => {
  beforeEach(() => { Object.assign(process.stdout, { isTTY: true, columns: 100, rows: 30 }); });
  afterEach(() => { Object.assign(process.stdout, { isTTY: realTty }); });
  it('one owner\'s release does not end another\'s hold, and only the last release paints', () => {
    const rl = new TerminalHarnessPrompter();
    const paint = vi.spyOn(rl, 'paintCurrent').mockImplementation(() => {});
    rl.holdPaints('startup');
    rl.holdPaints('follow'); // a window joining a running turn within the startup wait
    rl.releasePaints('startup'); // the startup timer fires: the join is still half built
    expect(rl.paintsHeld).toBe(true);
    expect(paint).not.toHaveBeenCalled();
    rl.releasePaints('follow');
    expect(rl.paintsHeld).toBe(false);
    expect(paint).toHaveBeenCalledTimes(1);
  });
  it('a board opening drops the turn\'s hold alone', () => {
    const rl = new TerminalHarnessPrompter();
    rl.holdPaints('startup');
    rl.holdPaints('follow');
    rl.dropPaintHold('follow');
    expect(rl.paintsHeld).toBe(true);
  });
});
