import { describe, expect, it, vi } from 'vitest';
import { admitResourceWorkload, pressureAverage, readHostPressure, ResourceBusyError } from './resource-admission.js';

describe('resource admission', () => {
  it('reads the selected PSI average and rejects missing or malformed measurements', () => {
    const sample = 'some avg10=87.20 avg60=2.00 total=1\nfull avg10=21.50 avg60=1.00 total=1';
    expect(pressureAverage(sample, 'some')).toBe(87.2);
    expect(pressureAverage(sample, 'full')).toBe(21.5);
    for (const sample of ['', 'full avg10=NaN', 'full avg10=101', 'full avg10=-1']) {
      expect(pressureAverage(sample, 'full')).toBeUndefined();
    }
  });

  it('uses CPU some and IO full and preserves available probes when one fails', async () => {
    const read = vi.fn(async (path: string) => {
      if (path.endsWith('/memory')) throw new Error('unavailable');
      return 'some avg10=85.00 total=1\nfull avg10=22.00 total=1';
    });
    expect(await readHostPressure('linux', read)).toEqual({ cpu: 85, io: 22, memory: undefined });
    read.mockClear();
    expect(await readHostPressure('darwin', read)).toEqual({});
    expect(read).not.toHaveBeenCalled();
  });

  it.each([{ memory: 10 }, { io: 20 }, { cpu: 80 }])('waits for recovery under %j', async pressure => {
    const probe = vi.fn().mockResolvedValueOnce(pressure).mockResolvedValueOnce({});
    await expect(admitResourceWorkload('command', undefined, probe)).resolves.toBeUndefined();
    expect(probe).toHaveBeenCalledTimes(2);
  });

  it('cancels a deferred launch before probing again', async () => {
    const stop = new AbortController();
    const probe = vi.fn(async () => ({ io: 25 }));
    const result = admitResourceWorkload('command', stop.signal, probe);
    await Promise.resolve();
    stop.abort();
    await expect(result).rejects.toMatchObject({ name: 'AbortError' });
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it('admits launches with low or unavailable measurements', async () => {
    await expect(admitResourceWorkload('browser', undefined, async () => ({ memory: 9, io: 19, cpu: 79 }))).resolves.toBeUndefined();
    await expect(admitResourceWorkload('command', undefined, async () => ({ cpu: NaN }))).resolves.toBeUndefined();
  });

  it('reports backpressure as a distinct local condition', () => {
    const error = new ResourceBusyError('io', 30);
    expect(error.message).toContain('not a command or website failure');
    expect(error.resource).toBe('io');
  });
});
