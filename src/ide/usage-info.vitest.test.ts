import { describe, expect, it } from 'vitest';
import { sessionEvent } from './session-event.js';
import { usageInfo } from './usage-info.js';
import type { HarnessSession } from '../session/model.js';

describe('usageInfo', () => {
  const now = Date.parse('2026-12-09T12:00:00Z');
  it('gives the label, what is left, and the window nearest its end with its reset', () => {
    const info = usageInfo('5h 42% left · weekly 80% left', [
      { name: 'five_hour', usedPct: 58, resetsAt: '2026-12-09T15:00:00Z' }, { name: 'seven_day', usedPct: 20, resetsAt: '2026-12-14T00:00:00Z' },
    ], now);
    expect(info).toMatchObject({ label: '5h 42% left · weekly 80% left', remaining: 42, resetsAt: '2026-12-09T15:00:00Z' });
    expect(info?.windowLabel).toBeTruthy();
  });
  it('is nothing without a label', () => expect(usageInfo(undefined, [], now)).toBeUndefined());
});

describe('the session snapshot', () => {
  it('carries the context gauge when the conversation has a reading', () => {
    const session = { id: 's', nativeHarness: 'claude', model: 'claude-haiku-5-5', lastUsage: { contextUsed: 10_000, contextWindow: 200_000, at: 'x' } } as unknown as HarnessSession;
    expect(sessionEvent(session).context).toMatchObject({ used: 10_000 });
    expect(sessionEvent({ id: 's' } as HarnessSession).context).toBeUndefined();
  });
});
