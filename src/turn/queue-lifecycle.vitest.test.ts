import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { HarnessSession } from '../session/model.js';
import { consumeSessionTurn, enqueueSessionTurn } from './checkpoint.js';

const logged: Array<[string, Record<string, unknown>]> = [];
vi.mock('../runtime/lifecycle-log.js', async (original) => ({ ...(await original<object>()), lifecycle: (event: string, fields: Record<string, unknown> = {}) => { logged.push([event, fields]); } }));

const session = (): HarnessSession => ({ id: 's' } as unknown as HarnessSession);
const at = '2026-12-08T00:00:00.000Z';

describe('the queue says what went in and what came out (ids only)', () => {
  beforeEach(() => { logged.length = 0; });

  it('queue.add carries the id, kind, steer mark and depth -- and never the message', () => {
    const s = session();
    enqueueSessionTurn(s, { id: 'q1', text: 'a secret prompt', submittedAt: at }, at);
    enqueueSessionTurn(s, { id: 'q2', text: 'another', submittedAt: at, steer: true } as never, at);
    expect(logged).toEqual([
      ['queue.add', { id: 'q1', kind: 'message', depth: 1 }],
      ['queue.add', { id: 'q2', kind: 'message', steer: true, depth: 2 }],
    ]);
    expect(JSON.stringify(logged)).not.toContain('secret');
  });

  it('a repeat of one already waiting adds nothing and says why it was dropped', () => {
    const s = session();
    enqueueSessionTurn(s, { id: 'q1', text: 'x', submittedAt: at }, at);
    enqueueSessionTurn(s, { id: 'q1', text: 'x', submittedAt: at }, at);
    expect(logged.map(([event]) => event)).toEqual(['queue.add', 'queue.duplicate']);
    expect(logged[1]![1]).toMatchObject({ id: 'q1', reason: 'same-id' });
  });

  it('queue.drop says which id left and how many wait; an id that was not there says nothing', () => {
    const s = session();
    enqueueSessionTurn(s, { id: 'q1', text: 'x', submittedAt: at }, at);
    enqueueSessionTurn(s, { id: 'q2', text: 'y', submittedAt: at }, at);
    logged.length = 0;
    expect(consumeSessionTurn(s, 'q1', 'started')).toBe(true);
    expect(consumeSessionTurn(s, 'nope')).toBe(false);
    expect(logged).toEqual([['queue.drop', { id: 'q1', reason: 'started', depth: 1 }]]);
  });
});
