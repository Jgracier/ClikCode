import { describe, expect, it } from 'vitest';
import type { HarnessSession } from '../session/model.js';
import { turnModelFields } from './turn-model-line.js';

const START = Date.parse('2026-12-08T10:00:00Z');
const usage = (at: string) => ({ at, input: 1200, output: 340, cacheRead: 900, contextUsed: 48_000, contextWindow: 200_000 });
const session = { id: 's', model: 'gpt-x', lastUsage: usage('2026-12-08T10:00:05Z') } as unknown as HarnessSession;

describe('the turn.model line', () => {
  it('names the model and the tokens of a completed turn -- numbers and names only, no outcome or time (worker.turn.end has them)', () => {
    expect(turnModelFields(session, 't1', START, 'completed')).toEqual({
      turnId: 't1', model: 'gpt-x', input: 1200, output: 340, cached: 900, contextUsed: 48_000, contextWindow: 200_000,
    });
  });

  it('carries no tokens for a turn that did not complete (the record on the session is an earlier turn\'s)', () => {
    expect(turnModelFields(session, 't2', START, 'cancelled')).toEqual({ turnId: 't2', model: 'gpt-x' });
  });

  it('a completed turn that recorded no usage of its own does not report the previous turn\'s', () => {
    const earlier = { id: 's', model: 'gpt-x', lastUsage: usage('2026-12-08T09:00:00Z') } as unknown as HarnessSession;
    expect(turnModelFields(earlier, 't3', START, 'completed')).toEqual({ turnId: 't3', model: 'gpt-x', usage: 'none' });
  });

  it('omits what the vendor did not report and says null when no model is known', () => {
    expect(turnModelFields({ id: 's' } as unknown as HarnessSession, 't4', START, 'completed')).toEqual({ turnId: 't4', model: null, usage: 'none' });
    expect(turnModelFields(undefined, 't5', START, 'completed').model).toBeNull();
  });
});
