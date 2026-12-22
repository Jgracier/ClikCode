import { describe, expect, it } from 'vitest';
import { contextUsageText } from './cost.js';
import type { HarnessSession } from '../../session/model.js';

const gateway = (lastUsage: HarnessSession['lastUsage']): HarnessSession => ({
  id: 's1', conversationId: 's1', route: 'gateway', accountId: null, provider: 'gateway', model: 'subq-savant-1.4', effort: 'platform-managed',
  permissionMode: 'auto', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', status: 'active', lastUsage,
} as HarnessSession);

describe('/cost context line', () => {
  it('measures the window by the latest call, never by the turn summed over its calls', () => {
    // MEASURED 2026-12-22: a subq-savant-1.4 turn read 72,371,315 input tokens over its steps against a 4M window.
    const text = contextUsageText(gateway({ input: 72_371_315, output: 40_000, contextUsed: 912_000, contextWindow: 4_000_000, at: '2026-12-22T00:00:00.000Z' }));
    expect(text).toContain('912k / 4.0M tokens (23%)');
    expect(text).toMatch(/input\s+72\.4M/);
  });

  it('says the window share is not reported when only the turn sums are', () => {
    const text = contextUsageText(gateway({ input: 72_371_315, output: 40_000, totalTokens: 72_411_315, contextWindow: 4_000_000, at: '2026-12-22T00:00:00.000Z' }));
    expect(text).toContain('window     not reported by');
    expect(text).not.toContain('100%');
    expect(text).toMatch(/total\s+72\.4M/);
  });
});
