import { describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readState } from '../session/state/read.js';
import { writeState } from '../session/state/write.js';
import { resetHarnessStateCaches } from '../session/state/index-file.js';
import type { HarnessSession } from '../session/model.js';
import { DurableTurnCheckpoint } from './turn-journal.js';

/** Enter again on a queued message the turn could not take in: it was marked to go into the turn, then unmarked to run next. */
describe('a queued message marked to steer in, then kept for the next turn', () => {
  it('is saved unmarked, so a stopped turn does not hand it back to the composer', async () => {
    const root = await mkdtemp(join(tmpdir(), 'clikcode-unmark-'));
    const previous = process.env.CLIKCODE_HOME;
    process.env.CLIKCODE_HOME = root;
    try {
      const state = await readState();
      const now = new Date(Date.now() - 60_000).toISOString();
      const session = { id: 's', route: 'gateway', accountId: null, provider: 'gateway', model: null, effort: 'platform-managed', permissionMode: 'bypass', createdAt: now, updatedAt: now, status: 'active', messages: [{ role: 'user', content: 'earlier' }] } as HarnessSession;
      state.sessions.push(session);
      await writeState(state);
      const checkpoint = await DurableTurnCheckpoint.start(state, session, 'go', undefined);
      await checkpoint.queue({ id: 'q', text: 'next', submittedAt: new Date().toISOString() }, false);
      expect(await checkpoint.mark('q')).toBe(true);
      resetHarnessStateCaches();
      expect((await readState({ transcripts: ['s'] })).sessions.find((item) => item.id === 's')!.queuedTurns?.[0]?.steer).toBe(true);
      expect(await checkpoint.unmark('q')).toBe(true);
      resetHarnessStateCaches();
      const stored = (await readState({ transcripts: ['s'] })).sessions.find((item) => item.id === 's')!;
      expect(stored.queuedTurns?.[0]?.id).toBe('q');
      expect(stored.queuedTurns?.[0]?.steer).toBeUndefined();
    } finally {
      if (previous === undefined) delete process.env.CLIKCODE_HOME; else process.env.CLIKCODE_HOME = previous;
      await rm(root, { recursive: true, force: true });
    }
  });
});
