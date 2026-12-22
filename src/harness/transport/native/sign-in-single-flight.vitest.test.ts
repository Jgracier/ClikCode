/** One sign-in per account at a time, whichever window or process asked. Seen 2026-12-22: the terminal and the phone bridge each opened
 * a Claude login for the same profile within a minute; each saw the other's write to the credential file and called it its own, and the
 * account ended with three records of one login. A second request joins the one under way and uses what it leaves. */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { singleFlightSignIn } from './sign-in-single-flight.js';

let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'cc-flight-')); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const flight = (key: string, landed: { value: boolean }, extra: { signal?: AbortSignal } = {}) => ({
  key, displayName: 'Claude Code', dir, pollMs: 15, landedSince: async () => landed.value, ...extra,
});

describe('a sign-in that is already under way for the account', () => {
  it('is joined, not run again: the second request uses the credential the first leaves', async () => {
    const landed = { value: false };
    const runs: string[] = [];
    const first = singleFlightSignIn(flight('claude|a', landed), async () => { runs.push('first'); await wait(120); landed.value = true; });
    await wait(30);
    const second = singleFlightSignIn(flight('claude|a', landed), async () => { runs.push('second'); });
    expect(await first).toBe('ran');
    expect(await second).toBe('joined');
    expect(runs).toEqual(['first']);
  });

  it('runs its own when the one it waited on failed and left nothing', async () => {
    const landed = { value: false };
    const runs: string[] = [];
    const first = singleFlightSignIn(flight('claude|a', landed), async () => { runs.push('first'); await wait(80); throw new Error('cancelled'); });
    await wait(30);
    const second = singleFlightSignIn(flight('claude|a', landed), async () => { runs.push('second'); });
    await expect(first).rejects.toThrow('cancelled');
    expect(await second).toBe('ran');
    expect(runs).toEqual(['first', 'second']);
  });

  it('lets sign-ins for different accounts run side by side', async () => {
    const landed = { value: false };
    const order: string[] = [];
    await Promise.all([
      singleFlightSignIn(flight('claude|a', landed), async () => { order.push('a:start'); await wait(60); order.push('a:end'); }),
      singleFlightSignIn(flight('claude|b', landed), async () => { order.push('b:start'); await wait(60); order.push('b:end'); }),
    ]);
    expect(order.slice(0, 2).sort()).toEqual(['a:start', 'b:start']);
  });

  it('gives the account back after a sign-in that throws, so the next one runs', async () => {
    const landed = { value: false };
    await expect(singleFlightSignIn(flight('claude|a', landed), async () => { throw new Error('boom'); })).rejects.toThrow('boom');
    expect(await singleFlightSignIn(flight('claude|a', landed), async () => undefined)).toBe('ran');
  });

  it('stops waiting when the person cancels', async () => {
    const landed = { value: false };
    const holder = singleFlightSignIn(flight('claude|a', landed), async () => { await wait(300); });
    await wait(30);
    const controller = new AbortController();
    const waiting = singleFlightSignIn(flight('claude|a', landed, { signal: controller.signal }), async () => undefined);
    setTimeout(() => controller.abort(), 40);
    await expect(waiting).rejects.toThrow(/cancelled/);
    await holder;
  });
});
