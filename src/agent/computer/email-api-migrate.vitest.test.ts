import { describe, expect, it, vi } from 'vitest';

const reads: string[] = [];
vi.mock('./credential-vault.js', async (original) => ({
  ...(await original<typeof import('./credential-vault.js')>()),
  readNamedSecret: vi.fn(async (_dir: string, name: string) => { reads.push(name); throw new Error('none'); }),
  namedSecretNames: vi.fn(async () => [] as string[]),
}));

import { emailConnected } from './email-api.js';

describe('the legacy single-mailbox migration', () => {
  it('looks for the old record once per state directory, not on every call', async () => {
    await emailConnected('/state-a');
    const first = reads.length;
    expect(first).toBeGreaterThan(0);
    await emailConnected('/state-a');
    await emailConnected('/state-a');
    expect(reads.length).toBe(first);
    await emailConnected('/state-b'); // another directory is its own check
    expect(reads.length).toBe(first * 2);
  });
});
