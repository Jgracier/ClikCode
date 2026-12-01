import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Page } from 'playwright-core';
import { evaluateOnPage } from './page-control.js';

vi.mock('./sensitive-fields.js', () => ({
  SENSITIVE: 'input[type=password]',
  sensitiveValues: async () => ['private-test-password'],
  keyFieldValues: async () => [],
  pageSecrets: async () => [],
  maskSensitive: async (_page: unknown, text: string) => text,
}));

afterEach(() => vi.useRealTimers());

function fixture(evaluateHandle: ReturnType<typeof vi.fn>) {
  const frame = { isDetached: () => false, evaluate: vi.fn().mockResolvedValue(1), evaluateHandle };
  const page = { frames: () => [frame], mainFrame: () => frame } as unknown as Page;
  return { page, frame, deps: { locate: vi.fn() } };
}

describe('page evaluation deadline', () => {
  it('times out a promise returned by the expression and releases a late handle', async () => {
    vi.useFakeTimers();
    let finish!: (handle: unknown) => void;
    const pending = new Promise(resolve => { finish = resolve; });
    const { page, frame, deps } = fixture(vi.fn().mockReturnValue(pending));
    const result = evaluateOnPage(page, { expression: 'new Promise(() => {})' }, deps);
    const check = expect(result).rejects.toThrow('did not finish in 15 seconds');
    await vi.advanceTimersByTimeAsync(15_000);
    await check;
    expect(frame.evaluate).toHaveBeenCalledTimes(2); // Restore sensitive fields after the timeout.
    const handle = { dispose: vi.fn().mockResolvedValue(undefined), evaluate: vi.fn() };
    finish(handle);
    await vi.advanceTimersByTimeAsync(0);
    expect(handle.dispose).toHaveBeenCalledOnce();
    expect(handle.evaluate).not.toHaveBeenCalled();
  });

  it('uses the remaining deadline when the expression yields a function', async () => {
    vi.useFakeTimers();
    const handle = { dispose: vi.fn().mockResolvedValue(undefined), evaluate: vi.fn(() => new Promise(() => {})) };
    const { page, deps } = fixture(vi.fn(() => new Promise(resolve => setTimeout(() => resolve(handle), 10_000))));
    const result = evaluateOnPage(page, { expression: '() => new Promise(() => {})' }, deps);
    const check = expect(result).rejects.toThrow('did not finish in 15 seconds');
    await vi.advanceTimersByTimeAsync(15_000);
    await check;
    expect(handle.dispose).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('scrubs successful answers and clears the deadline', async () => {
    vi.useFakeTimers();
    const handle = { dispose: vi.fn().mockResolvedValue(undefined), evaluate: vi.fn().mockResolvedValue('private-test-password') };
    const { page, deps } = fixture(vi.fn().mockResolvedValue(handle));
    expect(await evaluateOnPage(page, { expression: 'document.title' }, deps)).toBe('"[hidden]"');
    expect(handle.dispose).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });
});
