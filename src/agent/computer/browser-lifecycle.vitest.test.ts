import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Browser, BrowserContext, Page } from 'playwright-core';
import { expect, it, vi } from 'vitest';
import { keepComputerPagesActive, releaseComputerBrowser } from './browser.js';
import { sharedState } from './shared-state.js';

it('disconnects shared and separate profile connections when a worker ends', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'cc-release-'));
  const running = sharedState('browser-running', () => new Map<string, Promise<{ browser: Browser; context: BrowserContext }>>());
  const closeMain = vi.fn(async () => undefined);
  const closeProfile = vi.fn(async () => undefined);
  const other = vi.fn(async () => undefined);
  const profileKey = `${dir}\u0000\u0000profile:signup`;
  const unrelated = `${dir}-other`;
  const connection = (close: () => Promise<void>) => Promise.resolve({ browser: { close } as Browser, context: {} as BrowserContext });
  running.set(dir, connection(closeMain));
  running.set(profileKey, connection(closeProfile));
  running.set(unrelated, connection(other));
  try {
    await releaseComputerBrowser(dir);
    expect(closeMain).toHaveBeenCalledOnce();
    expect(closeProfile).toHaveBeenCalledOnce();
    expect(other).not.toHaveBeenCalled();
    expect(running.has(dir)).toBe(false);
    expect(running.has(profileKey)).toBe(false);
    expect(running.has(unrelated)).toBe(true);
  } finally {
    running.delete(dir); running.delete(profileKey); running.delete(unrelated);
    await rm(dir, { recursive: true, force: true });
  }
});


it('keeps a page active during a long tool call and stops refreshing when it ends', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
  const dir = '/isolated-heartbeat';
  const key = `${dir}\u0000working`;
  const page = { isClosed: () => false } as Page;
  const owned = sharedState('browser-owned', () => new Map<string, Page[]>());
  const held = sharedState('browser-held', () => new WeakMap());
  const sweeps = sharedState('browser-last-sweep', () => new Map<string, number>());
  const entry = { id: Promise.resolve(undefined), openedAt: Date.now(), lastUsedAt: 0, written: Date.now(), parked: false };
  owned.set(key, [page]); held.set(page, entry); sweeps.set(dir, Date.now());
  const stop = keepComputerPagesActive(dir, 'working');
  try {
    expect(entry.lastUsedAt).toBe(1_000_000);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(entry.lastUsedAt).toBe(1_005_000);
    stop();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(entry.lastUsedAt).toBe(1_005_000);
  } finally {
    stop(); owned.delete(key); held.delete(page); sweeps.delete(dir); vi.useRealTimers();
  }
});
