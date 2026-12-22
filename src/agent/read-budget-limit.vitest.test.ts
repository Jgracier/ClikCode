/** One compaction rule for ClikCode's own agent: the view its model reads is held within the threshold when one is set. */
import { describe, expect, it } from 'vitest';
import { readBudgetFor } from './turn-runtime.js';

describe('readBudgetFor', () => {
  it('off: only what the model can read bounds it, and nothing when it says nothing', () => {
    expect(readBudgetFor({ contextHints: { readableTokens: 40_000 } }, undefined)).toBe(40_000);
    expect(readBudgetFor({}, undefined)).toBeUndefined();
  });

  it('with a threshold: the smaller of the threshold and what the model can read', () => {
    expect(readBudgetFor({}, 150_000)).toBe(150_000);
    expect(readBudgetFor({ contextHints: { readableTokens: 40_000 } }, 150_000)).toBe(40_000);
    expect(readBudgetFor({ contextHints: { readableTokens: 400_000 } }, 150_000)).toBe(150_000);
  });
});
