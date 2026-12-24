import { describe, expect, it } from 'vitest';
import { queueWaitLine, sameQueueWait } from './queue-wait.js';

describe('the line a held queue shows', () => {
  const now = new Date(2026, 11, 23, 16, 0).getTime();
  it('says until when, why in the refusal\'s words, and what the person can do', () => {
    expect(queueWaitLine({ reason: 'model', until: new Date(2026, 11, 24, 13, 39).toISOString(), detail: 'subq-savant-1.4 is paused' }, now))
      .toBe('Queue waiting until 1:39PM Thursday Dec 24: subq-savant-1.4 is paused · /model to change it');
    expect(queueWaitLine({ reason: 'model', detail: 'Every provider is out of credit' }, now))
      .toBe('Queue waiting until your next message: Every provider is out of credit · /model to change it');
    expect(queueWaitLine({ reason: 'usage', until: new Date(2026, 11, 23, 18, 5).toISOString() }, now))
      .toBe('Queue waiting until 6:05PM: every account of this provider is out of usage · /provider to move it');
  });
  it('is the same wait only when nothing about it changed', () => {
    expect(sameQueueWait({ reason: 'model', detail: 'x' }, { reason: 'model', detail: 'x' })).toBe(true);
    expect(sameQueueWait({ reason: 'model', detail: 'x' }, { reason: 'model', detail: 'y' })).toBe(false);
    expect(sameQueueWait(undefined, { reason: 'usage' })).toBe(false);
  });
});
