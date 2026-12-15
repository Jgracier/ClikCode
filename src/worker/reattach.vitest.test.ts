import { expect, it, vi } from 'vitest';
import { reattachWorker } from './reattach.js';

it('returns the first successful attach and stops there', async () => {
  const attach = vi.fn(async () => 'worker');
  const sleep = vi.fn(async () => undefined);
  expect(await reattachWorker(attach, { waits: [10, 20], sleep })).toBe('worker');
  expect(attach).toHaveBeenCalledTimes(1);
  expect(sleep).not.toHaveBeenCalled();
});

it('waits the given times between attempts, and makes one last attempt after the last wait', async () => {
  const calls: number[] = [];
  const attach = vi.fn(async () => { calls.push(1); return undefined; });
  const waits: number[] = [];
  await reattachWorker(attach, { waits: [10, 20], sleep: async (ms) => { waits.push(ms); } });
  expect(attach).toHaveBeenCalledTimes(3);
  expect(waits).toEqual([10, 20]);
});

it('stops as soon as the caller no longer needs it', async () => {
  let done = false;
  const attach = vi.fn(async () => undefined);
  const sleep = vi.fn(async () => { done = true; });
  await reattachWorker(attach, { waits: [10, 20], sleep, stop: () => done });
  expect(attach).toHaveBeenCalledTimes(1);
  expect(sleep).toHaveBeenCalledTimes(1);
});
