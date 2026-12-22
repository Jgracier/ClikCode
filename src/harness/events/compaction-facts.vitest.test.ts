import { describe, expect, it } from 'vitest';
import { vendorCompactionFacts } from './compaction-facts.js';

describe("Claude Code's compaction record", () => {
  it('reads the stream-json boundary and the ACP row alike', () => {
    expect(vendorCompactionFacts({ trigger: 'auto', pre_tokens: 346_422, post_tokens: 13_588 })).toEqual({ trigger: 'auto', preTokens: 346_422, postTokens: 13_588 });
    expect(vendorCompactionFacts({ trigger: 'automatic', preTokens: 367_114, postTokens: 17_418, durationMs: 5 })).toEqual({ trigger: 'auto', preTokens: 367_114, postTokens: 17_418 });
    expect(vendorCompactionFacts({ trigger: 'idle', preTokens: 412_000 })).toEqual({ trigger: 'idle', preTokens: 412_000 });
    expect(vendorCompactionFacts({ trigger: 'manual' })).toEqual({ trigger: 'manual' });
  });

  it('is nothing without a trigger', () => {
    expect(vendorCompactionFacts({ error: 'out of usage' })).toBeUndefined();
    expect(vendorCompactionFacts(undefined)).toBeUndefined();
  });
});
