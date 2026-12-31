import { describe, expect, it } from 'vitest';
import { vendorKnownIdle } from './vendor-process.js';

describe('vendorKnownIdle', () => {
  it('is true for a chat with no vendor process open: nothing it started can still run', async () => {
    expect(await vendorKnownIdle('no-such-chat-for-vendor-idle')).toBe(true);
  });
});
