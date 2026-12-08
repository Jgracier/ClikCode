import { describe, expect, it } from 'vitest';
import { ExpectedRefusal, isExpectedRefusal } from './expected-refusal.js';

describe('ExpectedRefusal', () => {
  it('is told apart from a real failure', () => {
    expect(isExpectedRefusal(new ExpectedRefusal('wrong chat'))).toBe(true);
    expect(isExpectedRefusal(new Error('boom'))).toBe(false);
    expect(new ExpectedRefusal('wrong chat').message).toBe('wrong chat');
  });
});
