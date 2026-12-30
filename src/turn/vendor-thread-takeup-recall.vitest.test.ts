/** Where recall starts after a take-up that kept only the newest turns. */
import { describe, expect, it } from 'vitest';
import type { HarnessSession } from '../session/model.js';
import { firstKeptMessage } from './vendor-thread-takeup.js';

const chat = (roles: Array<'user' | 'assistant'>): HarnessSession => ({
  id: 's', route: 'local', accountId: null, provider: null, model: null, createdAt: '2026-10-04T00:00:00.000Z',
  updatedAt: '2026-10-04T00:00:00.000Z', status: 'active',
  messages: roles.map((role, index) => ({ role, content: `${role} ${index}` })),
} as never as HarnessSession);

describe('firstKeptMessage', () => {
  it('is the request that opens the first turn kept', () => {
    const session = chat(['user', 'assistant', 'user', 'assistant', 'assistant', 'user', 'assistant']);
    expect(firstKeptMessage(session, 0)).toBe(0);
    expect(firstKeptMessage(session, 1)).toBe(2);
    expect(firstKeptMessage(session, 2)).toBe(5);
  });

  it('counts an answer with no request before it as a turn of its own', () => {
    const session = chat(['assistant', 'user', 'assistant']);
    expect(firstKeptMessage(session, 1)).toBe(1);
  });

  it('is the whole conversation when every turn was left out', () => {
    expect(firstKeptMessage(chat(['user', 'assistant']), 5)).toBe(2);
  });
});
