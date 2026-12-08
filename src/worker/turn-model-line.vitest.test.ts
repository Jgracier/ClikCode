import { describe, expect, it } from 'vitest';
import type { HarnessSession } from '../session/model.js';
import { turnModelFields } from './turn-model-line.js';

const session = { id: 's', model: 'gpt-x', lastUsage: { at: 't', input: 1200, output: 340, cacheRead: 900, contextUsed: 48_000, contextWindow: 200_000 } } as unknown as HarnessSession;

describe('the turn.model line', () => {
  it('names the model, the time and the tokens of a completed turn -- numbers and names only', () => {
    expect(turnModelFields(session, 't1', 4210, 'completed')).toEqual({
      turnId: 't1', model: 'gpt-x', ms: 4210, outcome: 'completed', input: 1200, output: 340, cached: 900, contextUsed: 48_000, contextWindow: 200_000,
    });
  });

  it('carries no tokens for a turn that did not complete (the record on the session is an earlier turn\'s)', () => {
    expect(turnModelFields(session, 't2', 90, 'cancelled')).toEqual({ turnId: 't2', model: 'gpt-x', ms: 90, outcome: 'cancelled' });
    expect(turnModelFields(session, 't3', 90, 'error: 429 slow down').outcome).toBe('error'); // the reason is a message, not a field of this line
  });

  it('omits what the vendor did not report and says null when no model is known', () => {
    expect(turnModelFields({ id: 's' } as unknown as HarnessSession, 't4', 5, 'completed')).toEqual({ turnId: 't4', model: null, ms: 5, outcome: 'completed' });
    expect(turnModelFields(undefined, 't5', 5, 'completed').model).toBeNull();
  });
});
