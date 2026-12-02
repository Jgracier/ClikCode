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

  it.each([{ memory: 10 }, { io: 20 }, { cpu: 80 }])('defers launches under %j and admits them after recovery', async pressure => {
    const probe = vi.fn().mockResolvedValueOnce(pressure).mockResolvedValueOnce({});
    await expect(admitResourceWorkload('command', probe)).rejects.toMatchObject({
      code: 'RESOURCE_BUSY', retryAfterMs: 10_000,
    });
    await expect(admitResourceWorkload('command', probe)).resolves.toBeUndefined();
  });

  it('admits launches with low or unavailable measurements', async () => {
    await expect(admitResourceWorkload('browser', async () => ({ memory: 9, io: 19, cpu: 79 }))).resolves.toBeUndefined();
    await expect(admitResourceWorkload('command', async () => ({ cpu: NaN }))).resolves.toBeUndefined();
  });

  it('reports backpressure as a distinct local condition', () => {
    const error = new ResourceBusyError('io', 30);
    expect(error.message).toContain('not a command or website failure');
    expect(error.resource).toBe('io');
  });
});
