import { describe, expect, it } from 'vitest';
import type { Locator, Page } from 'playwright-core';
import { frameOf } from './computer-web.js';

const page = { mainFrame: () => 'main' } as unknown as Page;
const locatorThatThrows = (message: string) => ({ elementHandle: async () => { throw new Error(message); } }) as unknown as Locator;

describe('frameOf', () => {
  it('says so when the target cannot be found, instead of acting on the top frame', async () => {
    await expect(frameOf(page, 'f2e12', async () => { throw new Error('No element f2e12'); })).rejects.toThrow('No element f2e12');
    await expect(frameOf(page, 'f2e12', async () => locatorThatThrows('Timeout 2000ms exceeded.'))).rejects.toThrow(/Timeout/);
  });
  it('falls back to the page only when the frame went away while asking', async () => {
    await expect(frameOf(page, 'f2e12', async () => locatorThatThrows('Frame was detached'))).resolves.toBe(page);
  });
  it('is the page when nothing is targeted, and the frame when the element lives in one', async () => {
    await expect(frameOf(page, undefined)).resolves.toBe(page);
    const frame = {};
    const found = { elementHandle: async () => ({ ownerFrame: async () => frame, dispose: async () => undefined }) } as unknown as Locator;
    await expect(frameOf(page, 'f1e1', async () => found)).resolves.toBe(frame);
  });
});
