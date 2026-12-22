/** A forgotten thread takes its context reading with it, and a thread over its window is let go. */
import { describe, expect, it } from 'vitest';
import type { HarnessSession } from './model.js';
import { forgetNativeThread } from './native-thread.js';
import { overWindow } from '../turn/vendor-turn.js';

describe('a thread past its window', () => {
  it('is over its window only when a known window is exceeded', () => {
    expect(overWindow({ contextUsed: 14_240_923, contextWindow: 1_000_000 })).toBe(true);
    expect(overWindow({ contextUsed: 930_000, contextWindow: 1_000_000 })).toBe(false);
    expect(overWindow({ contextUsed: 5_000_000 })).toBe(false);
    expect(overWindow(undefined)).toBe(false);
  });

  it('forgetting the thread drops how full it was, so the next thread is measured on its own', () => {
    const session = {
      id: 's', nativeHarness: 'claude', nativeSessionId: 'old',
      lastUsage: { contextUsed: 14_240_923, contextWindow: 1_000_000, costUsd: 0, at: '2026-12-22T17:31:14.151Z' },
    } as unknown as HarnessSession;
    forgetNativeThread(session);
    expect(session.nativeSessionId).toBeUndefined();
    expect(session.lastUsage).toEqual({ contextWindow: 1_000_000, costUsd: 0, at: '2026-12-22T17:31:14.151Z' });
    expect(overWindow(session.lastUsage)).toBe(false);
  });
});
